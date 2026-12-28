# Video Generation MCP Server

MCP server that makes videos with sound, using Google Gemini Omni Flash.
The model is set in one place: `MODEL` in `src/index.ts`.

This server was called `veo-mcp`. Google shut down the Veo models in the Gemini API in
2026 and names Omni Flash as the replacement. See
[Moving from veo-mcp](#moving-from-veo-mcp).

## Tools

| Tool | What it does |
|------|--------------|
| `video_generate` | Text to video |
| `video_from_image` | Animate a still image |
| `video_transition` | Video from a first frame to a last frame |
| `video_extend` | Continue a video by 3 to 10 seconds, 30 seconds in all |
| `video_edit` | Change a video with one sentence |
| `video_status` | Check a background generation and save its video |
| `video_history` | List the videos of this session, and generations not saved yet |
| `video_cleanup` | Delete videos of this session |

Each finished answer names the file, the length, the resolution and the estimated
price. Videos are MP4 files in `~/Documents/veo_generated/`.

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
cd MCPServers/video-generation-mcp
npm ci --no-workspaces
npm run build
```

`--no-workspaces` keeps the install inside this folder. Without it, npm can remove the
installed packages of the other servers in the repository.

Then add the server to Claude Code:

```bash
claude mcp add video-generation-mcp --env GOOGLE_API_KEY=your-key-here -- node /path/to/MCPServers/video-generation-mcp/dist/index.js
```

The server reads `GOOGLE_API_KEY` or `GEMINI_API_KEY`. If both are set, it uses
`GOOGLE_API_KEY`.

## Parameters

`video_generate`, `video_from_image` and `video_transition` share these:

| Parameter | Default | Values |
|-----------|---------|--------|
| `prompt` | required | What you want to see and hear |
| `duration` | 8 | Whole seconds, 3 to 15; 3 to 10 for a transition |
| `resolution` | `720p` | `360p`, `720p`, `1080p`, `4k` |
| `aspectRatio` | `16:9` | `16:9`, `9:16` |
| `background` | false | Return at once with an operation ID |
| `model` | The Omni Flash model | Only this one |

The others:

| Tool | Parameter | Meaning |
|------|-----------|---------|
| `video_generate` | `negativePrompt` | Things to leave out. Omni has no such setting, so the server adds them to the prompt |
| `video_from_image` | `imagePath` | PNG, JPEG or WebP |
| `video_transition` | `firstFrame`, `lastFrame` | PNG, JPEG or WebP |
| `video_extend` | `videoPath`, `prompt`, `duration`, `background` | `duration` is the seconds to add: 3 to 10, default 8 |
| `video_edit` | `prompt`, `videoPath`, `background` | Without `videoPath`: the last video made. Up to 15 seconds long |
| `video_status` | `operationId` | From the answer that started the generation |
| `video_cleanup` | `videoId` or `all` | The ID is in the history |

## Good to know

- Omni likes to cut between shots. For one shot, write "a single continuous shot, no
  scene cuts".
- Describe the sound you want, or write "no dialogue" or "no music".
- For an edit, keep the sentence short and add "Keep everything else the same."
- Extending, editing, history and cleanup only know the videos of the current session.
- If a video is not ready after 10 minutes, or its download fails, the answer names the
  operation ID. Give it to `video_status` in the same session.
- A generation that fails is not tried again, because each try can cost money.
- If your client stops waiting, the generation goes on. `video_history` shows its
  operation ID. To avoid this for long videos, use `background`.

## Moving from veo-mcp

The server and all its tools have new names, and the old names do not work any more.
Add the new server as shown above, then remove the old one:

```bash
claude mcp remove veo-mcp --scope user
```

A permission rule `mcp__veo-mcp__*` becomes `mcp__video-generation-mcp__*`.

| Old tool | New tool |
|----------|----------|
| `veo_generate_video` | `video_generate` |
| `veo_generate_from_image` | `video_from_image` |
| `veo_generate_transition` | `video_transition` |
| `veo_extend_video` | `video_extend` |
| `veo_edit_video` | `video_edit` |
| `veo_check_operation_status` | `video_status` |
| `veo_get_video_history` | `video_history` |
| `veo_cleanup` | `video_cleanup` |

Videos are still saved in `~/Documents/veo_generated/`.

Other changes from the Veo version:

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
