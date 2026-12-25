// An inflater produces at most one output buffer per call to the wasm process function, and the
// wrapper must stop calling it once the readable queue holds 1 MiB the reader has not taken. It used
// to wait for the reader once per write and then inflate the whole input chunk in one synchronous
// loop, enqueuing every buffer it produced, so a few kilobytes of input repeating the longest match
// expanded to hundreds of megabytes in memory before the reader could see the first byte, cancel,
// or check a size. Each stream below is a fixed Huffman block made of one literal followed by copies
// of the longest match at distance 1 (258 bytes per 13 bits in deflate, 65538 bytes per 29 bits in
// deflate64). The whole input is written at once and the bytes produced are counted through the
// exports: a stream nobody reads may produce no more than the budget plus one buffer, a reader
// taking one buffer and cancelling must stop the stream and reject the write, and a reader taking
// everything must get the expected content. A cancel can also land between the end of a wait and the
// next process call, when the zlib state is already freed, so it is tried at successive microtasks:
// whatever the timing, nothing may be processed after it and the write must reject with its reason.
// Aborting the writable side while a write or a close waits for a reader that takes nothing must end
// the wait, or abort() never settles since it runs once the operation in flight has.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';

const SETTLE_DELAY = 50;
const CANCEL_OFFSETS = 40;
const INPUT_PIECE_LENGTH = 32 * 1024;
const OUTPUT_BUDGET = 1024 * 1024;
const OUTPUT_BUFFER_LENGTH = 64 * 1024;
const MAX_UNREAD_LENGTH = OUTPUT_BUDGET + OUTPUT_BUFFER_LENGTH;
const MAX_LENGTH_AFTER_CANCEL = MAX_UNREAD_LENGTH + OUTPUT_BUFFER_LENGTH;

await (async () => {
    const wasmPath = process.argv[2] || join('dist', 'zlib-streams-dev.wasm');
    if (!existsSync(wasmPath)) {
        console.error('wasm not found:', wasmPath);
        process.exit(1);
    }
    const wasmBuf = readFileSync(wasmPath);
    const { instance } = await WebAssembly.instantiate(wasmBuf, { env: { emscripten_notify_memory_growth: () => { } } });
    const exports = instance.exports;
    let produced = 0;
    let calls = 0;
    const countingExports = Object.assign({}, exports, {
        deflate_process: (...args) => count(exports.deflate_process(...args)),
        inflate_process: (...args) => count(exports.inflate_process(...args)),
        inflate9_process: (...args) => count(exports.inflate9_process(...args))
    });
    const count = result => {
        calls++;
        produced += result & 0x00ffffff;
        return result;
    };
    const mod = await import('../api/zlib-streams.js');
    mod.setWasmExports(countingExports);
    const failures = [];
    const checkAbort = async (label, stream, writer) => {
        const reason = new Error(label);
        await settle();
        const outcome = await Promise.race([writer.abort(reason).then(() => 'settled', () => 'settled'), settle().then(() => 'pending')]);
        const read = await Promise.race([stream.readable.getReader().read().then(() => 'resolved', error => error), settle().then(() => 'pending')]);
        if (outcome != 'settled' || read !== reason) {
            failures.push(label + ': abort ' + outcome + ', read got ' + (read.message || read));
        }
    };
    const streams = [
        { format: 'deflate-raw', compressed: bomb(20000, 0b11000101, 0), expectedLength: 1 + 20000 * 258 },
        { format: 'deflate64-raw', compressed: bomb(200, 0b11000101, 16), expectedLength: 1 + 200 * 65538 }
    ];
    for (const { format, compressed, expectedLength } of streams) {
        produced = 0;
        const unread = new mod.DecompressionStreamZlib(format);
        const unreadWriter = unread.writable.getWriter();
        unreadWriter.write(compressed).catch(() => { });
        await settle();
        if (produced > MAX_UNREAD_LENGTH) {
            failures.push(format + ': ' + produced + ' bytes produced with no reader');
        }
        await unread.readable.cancel(new Error('done'));
        produced = 0;
        const cancelled = new mod.DecompressionStreamZlib(format);
        const cancelledWriter = cancelled.writable.getWriter();
        const write = cancelledWriter.write(compressed).then(() => 'resolved', () => 'rejected');
        const reader = cancelled.readable.getReader();
        await reader.read();
        await reader.cancel(new Error('cancelled by the reader'));
        const writeOutcome = await Promise.race([write, settle().then(() => 'pending')]);
        if (produced > MAX_LENGTH_AFTER_CANCEL) {
            failures.push(format + ': ' + produced + ' bytes produced for a reader taking one buffer');
        }
        if (writeOutcome != 'rejected') {
            failures.push(format + ': write ' + writeOutcome + ' after the reader cancelled');
        }
        for (let offset = 0; offset < CANCEL_OFFSETS; offset++) {
            const raced = new mod.DecompressionStreamZlib(format);
            const reason = new Error('cancelled at offset ' + offset);
            const racedWrite = raced.writable.getWriter().write(compressed).then(() => 'resolved', error => error);
            const racedReader = raced.readable.getReader();
            for (let tick = 0; tick < offset; tick++) {
                await null;
            }
            const racedCancel = racedReader.cancel(reason);
            const callsAtCancel = calls;
            const outcome = await racedWrite;
            await racedCancel;
            if (outcome !== reason || calls > callsAtCancel) {
                failures.push(format + ': cancel at microtask ' + offset + ', ' + (calls - callsAtCancel) + ' process calls after it, write got ' + (outcome.message || outcome));
            }
        }
        const aborted = new mod.DecompressionStreamZlib(format);
        const abortedWriter = aborted.writable.getWriter();
        abortedWriter.closed.catch(() => { });
        abortedWriter.write(compressed).catch(() => { });
        await checkAbort(format + ', abort during a write', aborted, abortedWriter);
        const complete = new mod.DecompressionStreamZlib(format);
        const completeWriter = complete.writable.getWriter();
        completeWriter.write(compressed).catch(() => { });
        completeWriter.close().catch(() => { });
        let length = 0;
        let valid = true;
        const completeReader = complete.readable.getReader();
        for (let result = await completeReader.read(); !result.done; result = await completeReader.read()) {
            for (let index = 0; index < result.value.length; index++) {
                valid = valid && result.value[index] == 65;
            }
            length += result.value.length;
        }
        if (length != expectedLength || !valid) {
            failures.push(format + ': read ' + length + ' bytes, expected ' + expectedLength + (valid ? '' : ', content differs'));
        }
    }
    // one process call per write, until the queue is full and only close() is left to wait
    const closing = new mod.CompressionStreamZlib('deflate-raw');
    const closingWriter = closing.writable.getWriter();
    closingWriter.closed.catch(() => { });
    produced = 0;
    while (produced < OUTPUT_BUDGET) {
        await closingWriter.write(randomBytes(INPUT_PIECE_LENGTH));
    }
    const closed = closingWriter.close().then(() => 'resolved', () => 'rejected');
    if (await Promise.race([closed, settle().then(() => 'pending')]) != 'pending') {
        failures.push('close() did not wait for the reader');
    }
    await checkAbort('abort during a close', closing, closingWriter);
    if (failures.length) {
        for (const failure of failures) {
            console.error('FAIL', failure);
        }
        process.exit(1);
    }
    console.log('PASS test_output_backpressure');
})();

function bomb(copies, lengthCode, lengthExtraBits) {
    const bytes = [];
    let bitBuffer = 0;
    let bitCount = 0;
    const putBits = (value, count) => {
        for (let index = 0; index < count; index++) {
            bitBuffer |= ((value >> index) & 1) << bitCount;
            if (++bitCount == 8) {
                bytes.push(bitBuffer);
                bitBuffer = 0;
                bitCount = 0;
            }
        }
    };
    const putCode = (code, length) => {
        for (let index = length - 1; index >= 0; index--) {
            putBits((code >> index) & 1, 1);
        }
    };
    putBits(1, 1);
    putBits(1, 2);
    putCode(0x30 + 65, 8);
    for (let copy = 0; copy < copies; copy++) {
        putCode(lengthCode, 8);
        putBits(0xffff, lengthExtraBits);
        putCode(0, 5);
    }
    putCode(0, 7);
    if (bitCount) {
        bytes.push(bitBuffer);
    }
    return new Uint8Array(bytes);
}

function settle() {
    return new Promise(resolve => setTimeout(resolve, SETTLE_DELAY));
}
