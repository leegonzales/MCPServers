/**
 * Test rig: a fake Gemini API on localhost, and the real MCP server started
 * against it over stdio. Only Google is faked; the SDK and the server are real.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

export const TEST_KEY = "test-key-not-real-0123456789";
/** One box of an MP4 file: its size, its type, its content. */
export function box(type, content = "") {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(8 + content.length);
    return Buffer.concat([head, Buffer.from(type + content, "latin1")]);
}

/** The boxes that the server looks for, in the order that Google sends them. */
export const CLIP = Buffer.concat([
    box("ftyp", "isom"),
    box("moov", "index"),
    box("free"),
    box("mdat", "picture and sound"),
]);

/** An interaction as the REST API returns it. */
export function interaction(id, status, video, extra = {}) {
    const content = video ? [{ type: "video", mime_type: "video/mp4", ...video }] : [];
    return {
        id,
        status,
        object: "interaction",
        model: "the-model",
        steps: video ? [{ type: "model_output", content }] : [],
        ...extra,
    };
}

export const inlineClip = { data: CLIP.toString("base64") };

/**
 * Starts the fake API and the server. Replace `fake.create`, `fake.get`,
 * `fake.file` or `fake.download` to script an answer; each returns
 * `{ status, json }` or `{ status, bytes }`, with `location` for a redirect. With
 * `cut: true` the connection breaks after the first bytes, with `drop: true` at once.
 */
export async function startRig(env = { GOOGLE_API_KEY: TEST_KEY }) {
    let count = 0;
    const fake = {
        requests: [],
        creates: () => fake.requests.filter((r) => r.method === "POST"),
        create: () => ({ json: interaction(`v1_${++count}`, "completed", inlineClip) }),
        get: (id) => ({ json: interaction(id, "completed", inlineClip) }),
        file: (name) => ({ json: { name, state: "ACTIVE" } }),
        download: () => ({ bytes: CLIP }),
    };

    const api = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        const request = {
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: text ? JSON.parse(text) : undefined,
        };
        fake.requests.push(request);

        const { pathname } = new URL(req.url, "http://localhost");
        const last = pathname.split("/").pop();
        let answer = { status: 404, json: { error: { message: `no route ${pathname}` } } };
        if (req.method === "POST" && last === "interactions") {
            answer = fake.create(request.body);
        } else if (pathname.includes("/interactions/")) {
            answer = fake.get(last);
        } else if (pathname.endsWith(":download")) {
            answer = fake.download(last);
        } else if (pathname.includes("/files/")) {
            answer = fake.file(`files/${last}`);
        }
        if (answer.drop) {
            res.destroy();
            return;
        }
        if (answer.cut) {
            res.writeHead(200, { "content-type": "video/mp4", "content-length": "1000000" });
            res.write(answer.bytes, () => setTimeout(() => res.destroy(), 100));
            return;
        }
        res.writeHead(answer.status ?? 200, {
            "content-type": answer.bytes ? "video/mp4" : "application/json",
            ...(answer.location && { location: answer.location }),
        });
        res.end(answer.bytes ?? JSON.stringify(answer.json ?? {}));
    });
    await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "video-generation-mcp-test-"));
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: {
            HOME: home,
            PATH: process.env.PATH,
            GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
            ...env,
        },
        stderr: "pipe",
    });
    let stderr = "";
    transport.stderr.on("data", (chunk) => (stderr += chunk));
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);

    return {
        fake,
        client,
        home,
        outputDir: path.join(home, "Documents", "veo_generated"),
        stderr: () => stderr,
        async call(name, args = {}) {
            const result = await client.callTool({ name, arguments: args });
            return { text: result.content[0].text, isError: Boolean(result.isError) };
        },
        /** The model that the server offers to its callers. */
        async model() {
            const { tools } = await client.listTools();
            const tool = tools.find((t) => t.name === "video_generate");
            return tool.inputSchema.properties.model.default;
        },
        image(name) {
            const file = path.join(home, name);
            fs.writeFileSync(file, `bytes of ${name}`);
            return file;
        },
        async stop() {
            await client.close();
            api.closeAllConnections();
            await new Promise((resolve) => api.close(resolve));
            fs.rmSync(home, { recursive: true, force: true });
        },
    };
}

/** The file path named in an answer. */
export function savedPath(text) {
    return text.match(/^Saved to: (.+)$/m)?.[1];
}
