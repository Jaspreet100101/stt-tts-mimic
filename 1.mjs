
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import Groq from "groq-sdk";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

// ==========================================
// CONFIGURATION
// ==========================================

const SAMPLE_RATE = 16000;
const CHANNELS = 1;

const THRESHOLD = 0.150
const SILENCE_DURATION = 1600;
const PRE_ROLL_MS = 300;

const FRAME_MS = 20;
const MIN_SPEECH_MS = 200;
const START_TRIGGER_MS = 60;
const MAX_RECORDING_MS = 20000;

const FRAME_BYTES =
    SAMPLE_RATE * CHANNELS * 2 * FRAME_MS / 1000;

const AUDIO_FILE = path.resolve("./audio.wav");
const SPEECH_FILE = path.resolve("./speech.wav");

let activeProcess = null;
let running = true;

// ==========================================
// CALCULATE MICROPHONE AMPLITUDE (RMS)
// ==========================================

function calculateRMS(buffer) {

    let sum = 0;
    const samples = buffer.length / 2;

    for (let i = 0; i < buffer.length; i += 2) {

        const sample = buffer.readInt16LE(i) / 32768;

        sum += sample * sample;
    }

    return Math.sqrt(sum / samples);
}

// ==========================================
// GENERATE WAV FILE FROM RAW PCM
// ==========================================

function createWav(pcm) {

    const header = Buffer.alloc(44);

    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVE", 8);

    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(CHANNELS, 22);
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * CHANNELS * 2, 28);
    header.writeUInt16LE(CHANNELS * 2, 32);
    header.writeUInt16LE(16, 34);

    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);

    return Buffer.concat([header, pcm]);
}

// ==========================================
// AUTOMATIC MICROPHONE RECORDING
// ==========================================

function recordAudio() {

    return new Promise((resolve, reject) => {

        console.log("\n🎤 Listening for speech...");

        const recorder = spawn("ffmpeg", [
            "-hide_banner",
            "-loglevel", "error",
            "-f", "pulse",
            "-i", "default",
            "-ac", String(CHANNELS),
            "-ar", String(SAMPLE_RATE),
            "-f", "s16le",
            "pipe:1"
        ], {
            stdio: ["ignore", "pipe", "inherit"]
        });

        activeProcess = recorder;

        let pending = Buffer.alloc(0);

        let preRoll = [];
        let recorded = [];

        let isRecording = false;
        let finishing = false;

        let silenceMs = 0;
        let speechMs = 0;
        let triggerMs = 0;
        let recordingMs = 0;

        let result = null;

        const maxPreRollFrames =
            Math.ceil(PRE_ROLL_MS / FRAME_MS);

        function finishRecording() {

            if (finishing) return;

            finishing = true;

            if (speechMs >= MIN_SPEECH_MS) {
                result = createWav(Buffer.concat(recorded));
            }

            recorder.kill("SIGTERM");
        }

        recorder.stdout.on("data", (chunk) => {

            if (finishing) return;

            pending = Buffer.concat([pending, chunk]);

            // Process fixed-size 20ms audio frames

            while (pending.length >= FRAME_BYTES) {

                const frame = pending.subarray(0, FRAME_BYTES);

                pending = pending.subarray(FRAME_BYTES);

                const rms = calculateRMS(frame);

                const isSpeech = rms >= THRESHOLD;

                const bar = "█".repeat(
                    Math.min(30, Math.round(rms * 150))
                );

                process.stdout.write(
                    `\r${isRecording ? "🔴 REC " : "🎤 WAIT"} ` +
                    `RMS: ${rms.toFixed(4)} ` +
                    `[${bar.padEnd(30, " ")}]`
                );

                // ------------------------------
                // WAITING FOR SPEECH
                // ------------------------------

                if (!isRecording) {

                    preRoll.push(Buffer.from(frame));

                    if (preRoll.length > maxPreRollFrames) {
                        preRoll.shift();
                    }

                    if (isSpeech) {
                        triggerMs += FRAME_MS;
                    } else {
                        triggerMs = 0;
                    }

                    // Avoid triggering on a single audio spike

                    if (triggerMs >= START_TRIGGER_MS) {

                        isRecording = true;

                        recorded = [...preRoll];

                        speechMs = triggerMs;
                        silenceMs = 0;
                        recordingMs = 0;

                        console.log("\n🟢 Speech detected!");
                    }

                    continue;
                }

                // ------------------------------
                // RECORDING SPEECH
                // ------------------------------

                recorded.push(Buffer.from(frame));

                recordingMs += FRAME_MS;

                if (isSpeech) {

                    speechMs += FRAME_MS;
                    silenceMs = 0;

                } else {

                    silenceMs += FRAME_MS;
                }

                // ------------------------------
                // AUTOMATIC STOP
                // ------------------------------

                if (
                    silenceMs >= SILENCE_DURATION ||
                    recordingMs >= MAX_RECORDING_MS
                ) {

                    console.log("\n\n⏹ Speech ended.");

                    finishRecording();

                    break;
                }
            }
        });

        recorder.once("error", (error) => {

            activeProcess = null;
            reject(error);
        });

        recorder.once("close", (code) => {

            activeProcess = null;

            if (!running) {
                resolve(null);
                return;
            }

            if (!finishing) {
                reject(
                    new Error(`Microphone process stopped: ${code}`)
                );
                return;
            }

            resolve(result);
        });
    });
}

// ==========================================
// SPEECH TO TEXT — WHISPER
// ==========================================

async function listen(audioBuffer) {

    const start = performance.now();

    console.log("⏳ Transcribing...");

    await fs.promises.writeFile(
        AUDIO_FILE,
        audioBuffer
    );

    const transcription =
        await groq.audio.transcriptions.create({

            file: fs.createReadStream(AUDIO_FILE),

            model: "whisper-large-v3-turbo",

            temperature: 0,

            response_format: "verbose_json",

            language: "en"
        });

    const text = transcription.text.trim();

    console.log(`\nYou said: ${text}`);

    console.log(
        `STT latency: ${
            Math.round(performance.now() - start)
        } ms`
    );

    return text;
}

// ==========================================
// TEXT TO SPEECH — ORPHEUS
// ==========================================

async function speak(text) {

    const start = performance.now();

    console.log("\n⏳ Generating speech...");

    const wav = await groq.audio.speech.create({

        model: "canopylabs/orpheus-v1-english",

        voice: "autumn",

        response_format: "wav",

        input: text
    });

    const buffer = Buffer.from(
        await wav.arrayBuffer()
    );

    await fs.promises.writeFile(
        SPEECH_FILE,
        buffer
    );

    console.log(
        `TTS latency: ${
            Math.round(performance.now() - start)
        } ms`
    );

    console.log("🔊 Speaking...");

    await new Promise((resolve, reject) => {

        const player = spawn("ffplay", [
            "-nodisp",
            "-autoexit",
            "-loglevel", "error",
            SPEECH_FILE
        ], {
            stdio: ["ignore", "ignore", "inherit"]
        });

        activeProcess = player;

        player.once("error", reject);

        player.once("close", (code) => {

            activeProcess = null;

            if (code === 0 || !running) {
                resolve();
            } else {
                reject(
                    new Error(`Playback failed: ${code}`)
                );
            }
        });
    });

    console.log("✓ Playback completed");
}

// ==========================================
// DELAY UTILITY
// ==========================================

function delay(ms) {

    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

process.on("SIGINT", () => {

    console.log("\n\nStopping assistant...");

    running = false;

    if (activeProcess) {
        activeProcess.kill("SIGTERM");
    }
});

// ==========================================
// MAIN APPLICATION
// ==========================================

async function main() {

    console.log("\n====================================");
    console.log("     AUTOMATIC VOICE ASSISTANT");
    console.log("====================================");
    console.log("STT       : Whisper Large V3 Turbo");
    console.log("TTS       : Orpheus V1 English");
    console.log("Voice     : Hannah");
    console.log("Detection : RMS Amplitude");
    console.log("Threshold :", THRESHOLD);
    console.log("Silence   :", SILENCE_DURATION, "ms");
    console.log("====================================");
    console.log("Speak naturally. Press Ctrl+C to exit.");

    try {

        while (running) {

            try {

                // Automatically detect and record speech

                const audio = await recordAudio();

                if (!running) break;

                if (!audio) {

                    console.log("Ignored short noise.");

                    continue;
                }

                // Convert speech into text

                const text = await listen(audio);

                if (!running) break;

                if (!text) {

                    console.log("No speech recognized.");

                    continue;
                }

                // Speak the recognized text

                await speak(text);

                // Prevent residual speaker audio
                // from triggering the microphone

                await delay(350);

            } catch (error) {

                console.error("\nError:", error.message);

                if (running) {
                    await delay(1000);
                }
            }
        }

    } finally {

        await Promise.all([
            fs.promises.rm(AUDIO_FILE, { force: true }),
            fs.promises.rm(SPEECH_FILE, { force: true })
        ]);
    }

    console.log("Assistant stopped.");
}

main().catch(console.error);
