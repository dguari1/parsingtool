// Builds waveform peaks for a video file without loading the whole file into memory.
//
// MP4/MOV: read only the file index (moov box), then read and decode the audio
// samples a small piece at a time with the browser's AudioDecoder (WebCodecs).
// Other formats: decode the full audio at a low sample rate, only for smaller files.
//
// Output: { peaks, duration }. "peaks" is a Float32Array of [max0, min0, max1, min1, ...]
// in the format wavesurfer.js v6 accepts for backend.setPeaks().

import { createFile, MP4BoxBuffer } from 'mp4box';

const MAX_BUCKETS = 300000;          // upper limit of waveform points (keeps redraw fast)
const MAX_BUCKETS_PER_SECOND = 200;
const FALLBACK_MAX_FILE_SIZE = 200 * 1024 * 1024; // full decode only below this size
const READ_GAP = 64 * 1024;          // merge audio reads that are this close together
const MAX_READ = 4 * 1024 * 1024;    // largest single read from disk
const UPDATE_INTERVAL_MS = 1000;     // how often to send partial waveforms

export class AbortError extends Error {}

function makePeakBuffer(duration) {
    const perSecond = Math.min(MAX_BUCKETS_PER_SECOND, MAX_BUCKETS / Math.max(duration, 1));
    const buckets = Math.max(1, Math.ceil(duration * perSecond));
    return { peaks: new Float32Array(buckets * 2), perSecond, buckets };
}

// Add one block of samples (one channel) to the peak buffer.
function addSamples(pb, data, startTime, sampleRate) {
    const { peaks, perSecond, buckets } = pb;
    let i = 0;
    let bucket = Math.floor(startTime * perSecond);
    while (i < data.length && bucket < buckets) {
        // index of the first sample that belongs to the next bucket
        const nextStart = Math.ceil(((bucket + 1) / perSecond - startTime) * sampleRate);
        const end = Math.min(data.length, Math.max(nextStart, i + 1));
        if (bucket >= 0) {
            let max = peaks[bucket * 2];
            let min = peaks[bucket * 2 + 1];
            for (let k = i; k < end; k++) {
                const v = data[k];
                if (v > max) max = v;
                if (v < min) min = v;
            }
            peaks[bucket * 2] = max;
            peaks[bucket * 2 + 1] = min;
        }
        i = end;
        bucket++;
    }
}

// ---------- MP4 / MOV ----------

async function readBytes(file, start, end) {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

// Find the top-level boxes needed by mp4box (ftyp and moov) without reading mdat.
async function readMp4Index(file) {
    const boxes = [];
    let pos = 0;
    let foundMoov = false;
    while (pos + 8 <= file.size) {
        const head = await readBytes(file, pos, Math.min(pos + 16, file.size));
        const view = new DataView(head.buffer);
        let size = view.getUint32(0);
        const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
        if (pos === 0 && type !== 'ftyp') return null; // not an MP4/MOV file
        if (size === 1) {
            if (head.length < 16) return null;
            size = Number(view.getBigUint64(8));
        } else if (size === 0) {
            size = file.size - pos;
        }
        if (size < 8) return null;
        if (type === 'ftyp' || type === 'moov') {
            boxes.push({ start: pos, data: await readBytes(file, pos, pos + size) });
            if (type === 'moov') foundMoov = true;
        }
        if (type === 'moof') return null; // fragmented MP4: use the fallback
        pos += size;
    }
    return foundMoov ? boxes : null;
}

function getAudioDescription(trak) {
    const entry = trak.mdia.minf.stbl.stsd.entries[0];
    const esds = entry && entry.esds;
    if (!esds || !esds.esd) return undefined;
    const dcd = esds.esd.findDescriptor(4);
    const dsi = dcd && dcd.findDescriptor(5);
    return dsi && dsi.data ? new Uint8Array(dsi.data) : undefined;
}

// Group samples into disk reads: neighbouring samples are read together.
function groupReads(samples) {
    const groups = [];
    let cur = null;
    for (const s of samples) {
        if (cur && s.offset >= cur.end && s.offset - cur.end <= READ_GAP && s.offset + s.size - cur.start <= MAX_READ) {
            cur.samples.push(s);
            cur.end = s.offset + s.size;
        } else {
            cur = { start: s.offset, end: s.offset + s.size, samples: [s] };
            groups.push(cur);
        }
    }
    return groups;
}

async function peaksFromMp4(file, { onUpdate, isCancelled }) {
    if (typeof window.AudioDecoder === 'undefined') return undefined;

    const boxes = await readMp4Index(file);
    if (!boxes) return undefined;

    const mp4 = createFile();
    let info = null;
    mp4.onReady = (i) => { info = i; };
    mp4.onError = () => {};
    // mp4box reads boxes in order, so give it ftyp and moov back to back.
    // Sample offsets come from the moov tables, so they still point to the real file.
    let fakeStart = 0;
    for (const box of boxes) {
        mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(box.data.buffer, fakeStart));
        fakeStart += box.data.length;
    }
    mp4.flush();
    if (!info) return undefined;

    const duration = info.duration / info.timescale;
    const track = info.audioTracks && info.audioTracks[0];
    if (!track) return { peaks: null, duration }; // video has no sound

    const config = {
        codec: track.codec,
        sampleRate: track.audio.sample_rate,
        numberOfChannels: track.audio.channel_count,
        description: getAudioDescription(mp4.getTrackById(track.id)),
    };
    if (!config.description) delete config.description;
    const support = await window.AudioDecoder.isConfigSupported(config).catch(() => null);
    if (!support || !support.supported) return undefined;

    const samples = mp4.getTrackById(track.id).samples;
    if (!samples || samples.length === 0) return undefined;

    const pb = makePeakBuffer(duration);
    let decodeError = null;
    let buffer = new Float32Array(0);

    const decoder = new window.AudioDecoder({
        output: (audioData) => {
            const n = audioData.numberOfFrames;
            if (buffer.length < n) buffer = new Float32Array(n);
            const t = audioData.timestamp / 1e6;
            const channels = Math.min(audioData.numberOfChannels, 2);
            for (let c = 0; c < channels; c++) {
                audioData.copyTo(buffer, { planeIndex: c, format: 'f32-planar' });
                addSamples(pb, buffer.subarray(0, n), t, audioData.sampleRate);
            }
            audioData.close();
        },
        error: (e) => { decodeError = e; },
    });
    decoder.configure(config);

    let lastUpdate = performance.now();
    try {
        for (const group of groupReads(samples)) {
            if (isCancelled()) throw new AbortError();
            if (decodeError) throw decodeError;
            const bytes = await readBytes(file, group.start, group.end);
            for (const s of group.samples) {
                const begin = s.offset - group.start;
                decoder.decode(new window.EncodedAudioChunk({
                    type: 'key',
                    timestamp: Math.round((s.cts / s.timescale) * 1e6),
                    duration: Math.round((s.duration / s.timescale) * 1e6),
                    data: bytes.subarray(begin, begin + s.size),
                }));
            }
            // let the decoder catch up so memory stays low
            while (decoder.decodeQueueSize > 100) {
                await new Promise((r) => setTimeout(r, 5));
            }
            if (performance.now() - lastUpdate > UPDATE_INTERVAL_MS) {
                lastUpdate = performance.now();
                onUpdate(pb.peaks, duration);
            }
        }
        await decoder.flush();
        if (decodeError) throw decodeError;
    } finally {
        if (decoder.state !== 'closed') decoder.close();
    }
    return { peaks: pb.peaks, duration };
}

// ---------- Fallback: full decode at a low sample rate ----------

async function peaksFromFullDecode(file) {
    if (file.size > FALLBACK_MAX_FILE_SIZE) return undefined;
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return undefined;
    // decodeAudioData resamples to the context's sample rate, so the result is small
    const ctx = new Ctx(1, 1, 8000);
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    const pb = makePeakBuffer(audio.duration);
    for (let c = 0; c < Math.min(audio.numberOfChannels, 2); c++) {
        addSamples(pb, audio.getChannelData(c), 0, audio.sampleRate);
    }
    return { peaks: pb.peaks, duration: audio.duration };
}

// Returns { peaks, duration }, or null when no waveform could be made.
// peaks is null when the video has no audio track.
export async function computePeaks(file, { onUpdate = () => {}, isCancelled = () => false } = {}) {
    try {
        const result = await peaksFromMp4(file, { onUpdate, isCancelled });
        if (result !== undefined) return result;
    } catch (e) {
        if (e instanceof AbortError) throw e;
        console.warn('Streaming waveform failed, trying full decode', e);
    }
    if (isCancelled()) throw new AbortError();
    try {
        const result = await peaksFromFullDecode(file);
        if (result !== undefined) return result;
    } catch (e) {
        console.warn('Could not decode audio for the waveform', e);
    }
    return null;
}
