#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { GoogleGenAI } from "@google/genai";
import type { Interactions } from "@google/genai";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";

// =============================================================================
// CONFIGURATION
// =============================================================================

const MODEL = "gemini-omni-1.2-flash";
// Named after the Veo version, so that old and new videos stay together
const OUTPUT_DIR = path.join(os.homedir(), "Documents", "veo_generated");
const POLL_INTERVAL_MS = 5_000;
const MAX_WAIT_MS = 10 * 60_000;
// The same variable that the Google SDK reads
const API_HOST = process.env.GOOGLE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com";

// Limits from https://ai.google.dev/gemini-api/docs/omni
const MIN_SECONDS = 3;
const MAX_SECONDS = 15; // one clip, and the longest clip that can be edited
const MAX_TRANSITION_SECONDS = 10;
const MAX_EXTENSION_SECONDS = 10;
const MAX_TOTAL_SECONDS = 30;

const RESOLUTIONS = ["360p", "720p", "1080p", "4k"] as const;
type Resolution = (typeof RESOLUTIONS)[number];

// US dollars for each second of video, from Google's price list
const PRICE_PER_SECOND: Record<Resolution, number> = {
    "360p": 0.023,
    "720p": 0.07,
    "1080p": 0.104,
    "4k": 0.209,
};

const IMAGE_TYPES: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
};

// =============================================================================
// SESSION STATE
// =============================================================================

/** One generation. `operationId` is the interaction ID at Google. */
interface Job {
    operationId: string;
    prompt: string;
    seconds: number; // length of the finished clip
    billedSeconds: number; // the part that this generation makes
    resolution: Resolution;
    aspectRatio: string;
    started: number;
}

interface GeneratedVideo extends Job {
    id: string;
    path: string;
    timestamp: Date;
}

const videoHistory: GeneratedVideo[] = [];
const pendingJobs = new Map<string, Job>();
const deletedOperations = new Set<string>();

// =============================================================================
// HELPERS
// =============================================================================

function apiKeys(): string[] {
    return [process.env.GOOGLE_API_KEY, process.env.GEMINI_API_KEY]
        .map((key) => key?.trim() ?? "")
        .filter(Boolean);
}

function getClient(): GoogleGenAI {
    const [apiKey] = apiKeys();
    if (!apiKey) {
        throw new Error(
            "Set GOOGLE_API_KEY or GEMINI_API_KEY. Get a key at https://aistudio.google.com/"
        );
    }
    // The SDK would follow a redirect with the key. Here a redirect is an error.
    const noRedirect: typeof fetch = (input, init) =>
        fetch(input, { ...init, redirect: "manual" });
    return new GoogleGenAI({ apiKey, httpOptions: { fetch: noRedirect } });
}

/** Google's own reason for a refused call, which the SDK can leave out of its message. */
function googleReason(error: Error & { body?: string; status?: number }): string | undefined {
    const reason = (error.body || error.message).match(/"message":\s*("(?:[^"\\]|\\.)*")/)?.[1];
    if (!reason) return undefined;
    let text = reason;
    try {
        text = JSON.parse(reason);
    } catch {
        // Broken JSON: the raw text still says more than a parse error.
    }
    return `Google answered HTTP ${error.status}: ${text}`;
}

/** The text of an error, with the API key taken out wherever it stands. */
function errorText(error: unknown): string {
    const message = error instanceof Error ? googleReason(error) || error.message : String(error);
    return apiKeys().reduce((text, key) => text.replaceAll(key, "[API key]"), message);
}

function answer(text: string): CallToolResult {
    return { content: [{ type: "text", text }] };
}

/** Runs a tool. Every error leaves through here, so none can carry the key. */
async function respond(work: () => Promise<string> | string): Promise<CallToolResult> {
    try {
        return answer(await work());
    } catch (error) {
        return { ...answer(`Error: ${errorText(error)}`), isError: true };
    }
}

function checkModel(model: string): void {
    if (model === MODEL) return;
    const reason = model.startsWith("veo-")
        ? `Google has shut down the Veo models in the Gemini API, so "${model}" no longer works.`
        : `This server does not support the model "${model}".`;
    throw new Error(`${reason} Use "${MODEL}", or leave the model out.`);
}

function readImage(imagePath: string): Interactions.ImageContent {
    const file = path.resolve(imagePath);
    const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!mimeType) {
        throw new Error(
            `Unsupported image format: ${file}. Supported: ${Object.keys(IMAGE_TYPES).join(", ")}`
        );
    }
    if (!fs.existsSync(file)) {
        throw new Error(`Image file not found: ${file}`);
    }
    return { type: "image", data: fs.readFileSync(file).toString("base64"), mime_type: mimeType };
}

function findVideo(videoPath: string): GeneratedVideo {
    const file = path.resolve(videoPath);
    const video = videoHistory.find((v) => v.path === file);
    if (!video) {
        throw new Error(`Only videos made in this session can be continued. Not one of them: ${file}`);
    }
    return video;
}

function describe(job: Job): string {
    const price = (job.billedSeconds * PRICE_PER_SECOND[job.resolution]).toFixed(2);
    const part = job.billedSeconds < job.seconds ? ` for the ${job.billedSeconds} new seconds` : "";
    return [
        `Length: ${job.seconds} s`,
        `Resolution: ${job.resolution} (${job.aspectRatio})`,
        `Estimated price: $${price}${part}`,
        `Model: ${MODEL}`,
        `Prompt: ${job.prompt}`,
    ].join("\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// =============================================================================
// GENERATION
// =============================================================================

type JobRequest = Omit<Job, "operationId" | "started" | "prompt"> & {
    input: Interactions.CreateModelInteractionParamsNonStreaming["input"];
    label: string;
    previous?: string;
    /** Left out for an edit, which keeps the length and shape of its source. */
    format?: { duration: string; aspect_ratio?: "16:9" | "9:16" };
};

/** Starts a generation, and waits for the clip unless `background` is set. */
async function generate(request: JobRequest, background: boolean): Promise<string> {
    const { input, label, previous, format, ...rest } = request;
    const ai = getClient();
    let interaction: Interactions.Interaction = await ai.interactions
        .create(
            {
                model: MODEL,
                input,
                background: true,
                previous_interaction_id: previous,
                response_format: {
                    type: "video",
                    delivery: "uri", // needed above 4 MB
                    resolution: request.resolution,
                    ...format,
                },
            },
            // The SDK repeats a failed call by default, and each one can be billed.
            { retries: { strategy: "none" } }
        )
        .catch((error) => {
            if (isRefusal(error)) throw error;
            throw new Error(
                `${errorText(error)}\nGoogle did not clearly refuse this, so a generation may have started and may cost money. Check your usage at https://aistudio.google.com/ before you try again.`
            );
        });

    const job: Job = { ...rest, prompt: label, operationId: interaction.id, started: Date.now() };
    pendingJobs.set(job.operationId, job);

    if (background) {
        return `Generation started.\n\nOperation ID: ${job.operationId}\n${describe(job)}\n\nUse video_status to get the video.`;
    }

    while (isRunning(interaction)) {
        if (Date.now() - job.started > MAX_WAIT_MS) {
            throw new Error(
                `The video is not ready after ${MAX_WAIT_MS / 60_000} minutes. ${stillRunning(job)}`
            );
        }
        await sleep(POLL_INTERVAL_MS);
        interaction = await poll(ai, job);
    }
    return describeSaved(await finish(ai, job, interaction));
}

/** A 4xx answer means that nothing was started; 408 (timeout) does not. */
function isRefusal(error: { status?: number }): boolean {
    const status = error.status ?? 0;
    return status >= 400 && status < 500 && status !== 408;
}

function stillRunning(job: Job): string {
    return `The generation may still finish and cost money, so do not start it again. Use video_status with operation ID ${job.operationId}.`;
}

async function poll(ai: GoogleGenAI, job: Job): Promise<Interactions.Interaction> {
    try {
        return await ai.interactions.get(job.operationId);
    } catch (error) {
        throw new Error(`Could not check the generation: ${errorText(error)}\n${stillRunning(job)}`);
    }
}

function isRunning(interaction: Interactions.Interaction): boolean {
    return interaction.status === "in_progress" || interaction.status === "queued";
}

const FINAL_STATUSES = ["completed", "failed", "cancelled", "incomplete", "budget_exceeded"];

/**
 * Walks the top-level boxes of an MP4 file. A cut-off file ends inside a box, or
 * lacks the index (moov) or the picture and sound (mdat).
 */
function checkMp4(bytes: Buffer): void {
    const found = new Set<string>();
    let at = 0;
    while (at + 8 <= bytes.length) {
        const type = bytes.toString("latin1", at + 4, at + 8);
        if (at === 0 && type !== "ftyp") break;
        let size = bytes.readUInt32BE(at);
        if (size === 0) size = bytes.length - at; // runs to the end of the file
        if (size === 1 && at + 16 <= bytes.length) size = Number(bytes.readBigUInt64BE(at + 8));
        if (size < 8) break;
        found.add(type);
        at += size;
    }
    if (!found.has("ftyp")) {
        throw new Error(`what Google sent is not an MP4 video (${bytes.length} bytes)`);
    }
    if (at > bytes.length || !found.has("moov") || !found.has("mdat")) {
        throw new Error(`the MP4 video is cut off (${bytes.length} bytes)`);
    }
}

/** Saves the clip of an interaction that has stopped running. */
async function finish(
    ai: GoogleGenAI,
    job: Job,
    interaction: Interactions.Interaction
): Promise<GeneratedVideo> {
    if (!FINAL_STATUSES.includes(interaction.status)) {
        throw new Error(`Google reports the status "${interaction.status}". ${stillRunning(job)}`);
    }
    const clip = interaction.output_video;
    if (interaction.status !== "completed" || !(clip?.data || clip?.uri)) {
        pendingJobs.delete(job.operationId);
        const reasons = interaction.errors?.map((e) => e.message).join("; ") || interaction.output_text;
        throw new Error(
            `Google returned no video (status: ${interaction.status}). ${reasons || "It gave no reason; its content filter may have blocked the prompt or the video."}`
        );
    }

    const id = `video-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const file = path.join(OUTPUT_DIR, `${id}.mp4`);
    try {
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        const bytes = clip.data ? Buffer.from(clip.data, "base64") : await download(ai, clip.uri!);
        checkMp4(bytes);
        fs.writeFileSync(file, bytes);
    } catch (error) {
        try {
            fs.rmSync(file, { force: true });
        } catch {
            // The error below matters more: it names the operation.
        }
        throw new Error(
            `The video was made but could not be saved: ${errorText(error)}\nTo try again, use video_status with operation ID ${job.operationId}.`
        );
    }

    const video: GeneratedVideo = { ...job, id, path: file, timestamp: new Date() };
    pendingJobs.delete(job.operationId);
    videoHistory.push(video);
    return video;
}

/**
 * Downloads by file name, not by the address in the answer, so that the key goes
 * in a header and only to the API host. Uses fetch because ai.files.download
 * ends the process when the connection breaks (@google/genai 3.12).
 */
async function download(ai: GoogleGenAI, uri: string): Promise<Buffer> {
    const name = uri.match(/files\/[\w-]+/)?.[0];
    if (!name) throw new Error("the answer holds no file name");
    const deadline = Date.now() + MAX_WAIT_MS;
    for (;;) {
        const { state } = await ai.files.get({ name });
        if (state === "ACTIVE") break;
        if (state === "FAILED") throw new Error("Google could not process the file");
        if (Date.now() > deadline) throw new Error("the file did not become ready in time");
        await sleep(POLL_INTERVAL_MS);
    }
    // fetch would take the key along to another host, so redirects are followed here.
    const api = new URL(API_HOST);
    let url = new URL(`/v1beta/${name}:download?alt=media`, api);
    for (let hop = 0; hop < 5; hop++) {
        const headers: Record<string, string> =
            url.origin === api.origin ? { "x-goog-api-key": apiKeys()[0] } : {};
        const response = await fetch(url, { headers, redirect: "manual" });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
            url = new URL(location, url);
            continue;
        }
        if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
    }
    throw new Error("the download was redirected too often");
}

function describeSaved(video: GeneratedVideo): string {
    return `Video ready.\n\nSaved to: ${video.path}\n${describe(video)}`;
}

// =============================================================================
// MCP SERVER
// =============================================================================

const server = new McpServer({ name: "video-generation-mcp", version: "3.0.0" });

const seconds = (max: number) => z.coerce.number().int().min(MIN_SECONDS).max(max);

const background = z
    .boolean()
    .default(false)
    .describe("Return at once with an operation ID instead of waiting for the video");

const common = {
    model: z.string().default(MODEL).describe(`Only ${MODEL}; the Veo models are shut down`),
    aspectRatio: z
        .enum(["16:9", "9:16"])
        .default("16:9")
        .describe("16:9 (landscape) or 9:16 (portrait)"),
    resolution: z
        .enum(RESOLUTIONS)
        .default("720p")
        .describe("Dollars per second: 360p 0.023, 720p 0.07, 1080p 0.104, 4k 0.209"),
    background,
};

server.registerTool(
    "video_generate",
    {
        description:
            "Generate a video with sound from a text prompt, using Google Gemini Omni Flash. Describe scene, camera, light and sound; put dialogue in quotes. For one shot without cuts, say so in the prompt.",
        inputSchema: {
            prompt: z.string().describe("Detailed video description"),
            duration: seconds(MAX_SECONDS).default(8).describe("Length in whole seconds, 3 to 15"),
            negativePrompt: z.string().optional().describe("Things to leave out; added to the prompt"),
            ...common,
        },
    },
    ({ prompt, duration, negativePrompt, model, aspectRatio, resolution, background }) =>
        respond(() => {
            checkModel(model);
            return generate(
                {
                    input: negativePrompt ? `${prompt}\n\nDo not include: ${negativePrompt}` : prompt,
                    label: prompt,
                    seconds: duration,
                    billedSeconds: duration,
                    resolution,
                    aspectRatio,
                    format: { duration: `${duration}s`, aspect_ratio: aspectRatio },
                },
                background
            );
        })
);

server.registerTool(
    "video_from_image",
    {
        description: "Animate a still image, with sound",
        inputSchema: {
            imagePath: z.string().describe("Path to the image (PNG, JPEG or WebP)"),
            prompt: z.string().describe("The motion, camera and sound you want"),
            duration: seconds(MAX_SECONDS).default(8).describe("Length in whole seconds, 3 to 15"),
            ...common,
        },
    },
    ({ imagePath, prompt, duration, model, aspectRatio, resolution, background }) =>
        respond(() => {
            checkModel(model);
            return generate(
                {
                    input: [
                        readImage(imagePath),
                        { type: "text", text: `Animate this image, using it as the first frame. ${prompt}` },
                    ],
                    label: `From image: ${prompt}`,
                    seconds: duration,
                    billedSeconds: duration,
                    resolution,
                    aspectRatio,
                    format: { duration: `${duration}s`, aspect_ratio: aspectRatio },
                },
                background
            );
        })
);

server.registerTool(
    "video_transition",
    {
        description: "Generate a video that moves from a first frame to a last frame",
        inputSchema: {
            firstFrame: z.string().describe("Path to the first image"),
            lastFrame: z.string().describe("Path to the last image"),
            prompt: z.string().describe("How the first image turns into the last"),
            duration: seconds(MAX_TRANSITION_SECONDS)
                .default(8)
                .describe("Length in whole seconds, 3 to 10"),
            ...common,
        },
    },
    ({ firstFrame, lastFrame, prompt, duration, model, aspectRatio, resolution, background }) =>
        respond(() => {
            checkModel(model);
            return generate(
                {
                    input: [
                        readImage(firstFrame),
                        readImage(lastFrame),
                        {
                            type: "text",
                            text: `Start on the first image and end on the second image. ${prompt}`,
                        },
                    ],
                    label: `Transition: ${prompt}`,
                    seconds: duration,
                    billedSeconds: duration,
                    resolution,
                    aspectRatio,
                    format: { duration: `${duration}s`, aspect_ratio: aspectRatio },
                },
                background
            );
        })
);

server.registerTool(
    "video_extend",
    {
        description:
            "Continue a video made in this session by 3 to 10 seconds, up to 30 seconds in all. Saves a new file.",
        inputSchema: {
            videoPath: z.string().describe("Path to a video made in this session"),
            prompt: z.string().describe("What happens next"),
            duration: seconds(MAX_EXTENSION_SECONDS)
                .default(8)
                .describe("Seconds to add, 3 to 10"),
            background,
        },
    },
    ({ videoPath, prompt, duration, background }) =>
        respond(() => {
            const video = findVideo(videoPath);
            const total = video.seconds + duration;
            if (total > MAX_TOTAL_SECONDS) {
                throw new Error(
                    `A video can be ${MAX_TOTAL_SECONDS} s long in all. This one is ${video.seconds} s, so ${duration} s more is too much.`
                );
            }
            return generate(
                {
                    input: `Extend this video. ${prompt}`,
                    label: `Extension: ${prompt}`,
                    previous: video.operationId,
                    seconds: total,
                    billedSeconds: duration,
                    resolution: video.resolution,
                    aspectRatio: video.aspectRatio,
                    format: { duration: `${duration}s` },
                },
                background
            );
        })
);

server.registerTool(
    "video_edit",
    {
        description:
            'Change a video made in this session with one sentence, for example "Make it snow. Keep everything else the same." Saves a new file. The video can be up to 15 seconds long.',
        inputSchema: {
            prompt: z.string().describe("The change you want"),
            videoPath: z.string().optional().describe("Path to the video; default: the last one made"),
            background,
        },
    },
    ({ prompt, videoPath, background }) =>
        respond(() => {
            const video = videoPath ? findVideo(videoPath) : videoHistory.at(-1);
            if (!video) throw new Error("No video has been made in this session yet.");
            if (video.seconds > MAX_SECONDS) {
                throw new Error(`Only videos up to ${MAX_SECONDS} s can be edited. This one is ${video.seconds} s.`);
            }
            return generate(
                {
                    input: prompt,
                    label: `Edit: ${prompt}`,
                    previous: video.operationId,
                    seconds: video.seconds,
                    billedSeconds: video.seconds,
                    resolution: video.resolution,
                    aspectRatio: video.aspectRatio,
                },
                background
            );
        })
);

server.registerTool(
    "video_history",
    { description: "List the videos of this session, newest first, and generations that are not saved yet" },
    () =>
        respond(() => {
            const unsaved = [...pendingJobs.values()].map(
                (job) =>
                    `Not saved yet. Do not start it again; use video_status.\nOperation ID: ${job.operationId}\n${describe(job)}`
            );
            const saved = videoHistory
                .slice()
                .reverse()
                .map((video) => {
                    const gone = fs.existsSync(video.path) ? "" : " (FILE DELETED)";
                    return `Video ID: ${video.id}${gone}\nSaved to: ${video.path}\n${describe(video)}\nTime: ${video.timestamp.toISOString()}`;
                });
            return (
                [...unsaved, ...saved].join("\n\n") ||
                "No videos have been made in this session yet."
            );
        })
);

server.registerTool(
    "video_status",
    {
        description: "Check a generation started in the background, and save the video when it is ready",
        inputSchema: { operationId: z.string().describe("Operation ID from the start of the generation") },
    },
    ({ operationId }) =>
        respond(async () => {
            const done = videoHistory.find((v) => v.operationId === operationId);
            if (done && !fs.existsSync(done.path)) {
                throw new Error(`The video was made, but its file is gone: ${done.path}`);
            }
            if (done) return describeSaved(done);
            if (deletedOperations.has(operationId)) {
                throw new Error("The video of this operation was deleted with video_cleanup.");
            }

            const job = pendingJobs.get(operationId);
            if (!job) {
                throw new Error(
                    `Unknown operation ID: ${operationId}. It failed, or it belongs to another session.`
                );
            }
            const ai = getClient();
            const interaction = await poll(ai, job);
            if (isRunning(interaction)) {
                const elapsed = Math.round((Date.now() - job.started) / 1000);
                return `Generation in progress after ${elapsed} s.\n\nOperation ID: ${operationId}\n${describe(job)}`;
            }
            return describeSaved(await finish(ai, job, interaction));
        })
);

server.registerTool(
    "video_cleanup",
    {
        description: "Delete videos made in this session to free disk space",
        inputSchema: {
            videoId: z.string().optional().describe("ID of one video to delete"),
            all: z.boolean().default(false).describe("Delete all videos of this session"),
        },
    },
    ({ videoId, all }) =>
        respond(() => {
            if (!all && !videoId) {
                throw new Error("Give videoId to delete one video, or all: true to delete all of them.");
            }
            const targets = videoHistory.filter((v) => all || v.id === videoId);
            if (videoId && targets.length === 0) throw new Error(`Video not found: ${videoId}`);

            let bytes = 0;
            for (const video of targets) {
                bytes += fs.statSync(video.path, { throwIfNoEntry: false })?.size ?? 0;
                fs.rmSync(video.path, { force: true });
                videoHistory.splice(videoHistory.indexOf(video), 1);
                deletedOperations.add(video.operationId);
            }
            return `Deleted: ${targets.length} video(s)\nSpace freed: ${(bytes / 1024 ** 2).toFixed(2)} MB`;
        })
);

// =============================================================================
// START SERVER
// =============================================================================

async function main(): Promise<void> {
    await server.connect(new StdioServerTransport());
    console.error("Video generation MCP server running on stdio");
}

main().catch((error) => {
    console.error("Fatal error:", errorText(error));
    process.exit(1);
});
