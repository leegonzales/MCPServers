# Veo MCP Server

MCP server that makes videos with sound, using Google Gemini Omni Flash
(`gemini-omni-1.2-flash`).

The server and its tools keep the name "veo" so that existing settings work. The Veo
models themselves are gone: Google shut them down in the Gemini API in 2026 and names
Omni Flash as the replacement.

## Tools

| Tool | What it does |
|------|--------------|
| `veo_generate_video` | Text to video |
| `veo_generate_from_image` | Animate a still image |
| `veo_generate_transition` | Video from a first frame to a last frame |
| `veo_extend_video` | Continue a video by 3 to 10 seconds, 30 seconds in all |
| `veo_edit_video` | Change a video with one sentence |
| `veo_check_operation_status` | Check a background generation and save its video |
| `veo_get_video_history` | List the videos of this session |
| `veo_cleanup` | Delete videos of this session |

Each answer names the file, the length, the resolution and the estimated price. Videos
are MP4 files in `~/Documents/veo_generated/`.

## Price

You need an API key with billing.

| Resolution | Dollars per second | 8 seconds |
|------------|--------------------|-----------|
| `360p` | 0.023 | 0.18 |
| `720p` (default) | 0.07 | 0.56 |
| `1080p` | 0.104 | 0.83 |
| `4k` | 0.209 | 1.67 |

The server works out the price from these rates and the length. Google also charges a
little for input text, images and video, which is not in the estimate. Current prices:
[Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing).

## Install

You need Node.js 22 or later, and an API key from
[Google AI Studio](https://aistudio.google.com/).

```bash
git clone https://github.com/leegonzales/MCPServers.git
cd MCPServers/veo-mcp
npm ci --no-workspaces
npm run build
```

`--no-workspaces` keeps the install inside this folder. Without it, npm can remove the
installed packages of the other servers in the repository.

Then add the server to Claude Code:

```bash
claude mcp add veo-mcp --env GOOGLE_API_KEY=your-key-here -- node /path/to/MCPServers/veo-mcp/dist/index.js
```

The server reads `GOOGLE_API_KEY` or `GEMINI_API_KEY`. If both are set, it uses
`GOOGLE_API_KEY`.

## Parameters

`veo_generate_video`, `veo_generate_from_image` and `veo_generate_transition` share these:

| Parameter | Default | Values |
|-----------|---------|--------|
| `prompt` | required | What you want to see and hear |
| `duration` | 8 | Whole seconds, 3 to 15; 3 to 10 for a transition |
| `resolution` | `720p` | `360p`, `720p`, `1080p`, `4k` |
| `aspectRatio` | `16:9` | `16:9`, `9:16` |
| `background` | false | Return at once with an operation ID |
| `model` | `gemini-omni-1.2-flash` | Only this one |

The others:

| Tool | Parameter | Meaning |
|------|-----------|---------|
| `veo_generate_video` | `negativePrompt` | Things to leave out. Omni has no such setting, so the server adds them to the prompt |
| `veo_generate_from_image` | `imagePath` | PNG, JPEG or WebP |
| `veo_generate_transition` | `firstFrame`, `lastFrame` | PNG, JPEG or WebP |
| `veo_extend_video` | `videoPath`, `prompt`, `duration`, `background` | `duration` is the seconds to add: 3 to 10, default 8 |
| `veo_edit_video` | `prompt`, `videoPath`, `background` | Without `videoPath`: the last video made. Up to 15 seconds long |
| `veo_check_operation_status` | `operationId` | From the answer that started the generation |
| `veo_cleanup` | `videoId` or `all` | The ID is in the history |

## Good to know

- Omni likes to cut between shots. For one shot, write "a single continuous shot, no
  scene cuts".
- Describe the sound you want, or write "no dialogue" or "no music".
- For an edit, keep the sentence short and add "Keep everything else the same."
- Extending, editing, history and cleanup only know the videos of the current session.
- If a video is not ready after 10 minutes, or its download fails, the answer names the
  operation ID. Give it to `veo_check_operation_status` in the same session.
- A generation that fails is not tried again, because each try can cost money.

## Changes from the Veo version

- An old Veo model name gives an error that names the model to use.
- `seed`, `enhancePrompt` and `generateAudio` are gone. Google's Omni guide does not
  offer them for video. Sound is always made; say in the prompt what you want to hear.
- An extension adds 3 to 10 seconds, up to 30 in all. Veo added 7 seconds up to 20 times.

## Development

```bash
npm test
```

This builds the server and runs it against a fake Gemini API on your own machine. It
needs no key and costs nothing.

`SPEC.md`, `SDK_FINDINGS.md` and `TEST_PLAN.md` describe the Veo version and are kept as
history.

## License

MIT
