# hypr-harness (Hyprland Spotlight & Quake system operator)

an intelligent, lightweight, zero-latency system operator command bar, push-to-talk voice agent, and slide-in continuous Quake console for Arch Linux and Hyprland, driven by Google Gemini, with the model negotiated at runtime from Gemini's advertised model list — no model name is hardcoded anywhere. three doors into the same operator: a pill, a microphone, and a console that drops out of the ceiling like it pays rent there.

- **spotlight mode (`SUPER + SPACE`)**: Ephemeral floating pill search bar styled with `wofi`. Fast, one-off system operations, queries, and widget triggers.
- **voice input mode (`SUPER + SHIFT + SPACE`)**: Push-to-talk speech operator with streaming Voice Activity Detection (VAD). Tap to start talking; auto-stops on silence (or manual re-press) and executes via Gemini multimodal transcription.
- **quake mode (`SUPER + \``)**: Slide-in dropdown continuous TUI console on a special workspace (`special:quake_operator`). Multi-turn conversations, live pop-up autocomplete for `/` commands and `@` file injections, inline output display, and autonomous self-healing execution loops.

---

## key features

### 1. three interaction modes
- **Spotlight Pill (`SUPER + SPACE`)**:
  - Floating pill search bar styled with `wofi`.
  - Auto-dismisses on focus loss or ESC (`close_on_focus_loss=true`).
- **Push-to-Talk Voice (`SUPER + SHIFT + SPACE`)**:
  - Streams audio at 16kHz mono.
  - Dynamically calibrates ambient noise floor and auto-stops after 1.2s of silence.
  - Can also be manually cut off by tapping the keybind a second time.
- **Quake Dropdown (`SUPER + \``)**:
  - Slides in vertically on `special:quake_operator`.
  - Real-time interactive pop-up menus for slash commands (`/history`, `/model`, `/clear`, `/status`, `/help`, `/reset`, `/exit`) and `@` file references.
  - Seamless toggle: Pressing `SUPER + \`` opens or slides the console away.

### 2. file reference injection (`@file`)
- Type `@` anywhere in the console to trigger an interactive filesystem autocomplete menu.
- When submitted, the referenced file's contents are resolved and injected into Gemini's context window.

### 3. runtime model negotiation & switcher (`/model`)
- **No hardcoded model names.** On use, the harness asks Gemini's models-list endpoint what currently exists, filters to general-purpose chat models that clear its capability floor (`generateContent`, input ≥ 65,536 tokens for system prompt + history + inspection output, output ≥ 2,048 tokens, specialist embedding/image/audio/live families excluded — the same model also transcribes voice audio), and picks the cheapest sufficient one deterministically.
- Gemini's list endpoint advertises neither pricing nor input modalities, so "cheapest" is approximated by the provider's tier vocabulary (lite-ish < flash < unmarked < pro-ish, stable before preview, newer version first within a tier) and modality is handled by exclusion plus description hints. The full policy and its limits are documented in `model_negotiation.ts`.
- The advertised list is cached on disk for 24h (`~/.config/hypr/harness/models-cache.json`); a stale cache is used with a warning if the network is down, and with no cache negotiation fails loudly instead of falling back to an invented name.
- Switch models on the fly via `/model` inside Quake (interactive picker) or `model` in Spotlight (2-column GTK table). The picker presents the negotiated models, cheapest sufficient first — what Gemini advertises today, not a baked-in list. A saved picker choice is honored while Gemini still advertises it; if it is retired, the harness warns and negotiates a replacement.
- To pin a model explicitly, set `HYPR_HARNESS_MODEL=<model-id>` (used verbatim, skips negotiation) or type `/model <model-id>`.

### 4. autonomous multi-turn tool loop & self-healing
- Executes safe read-only inspection commands (`grep`, `cat`, `hyprctl`, `pacman -Q`, `systemctl status`) across up to 8 reasoning iterations.
- If an executed command fails in the Quake dropdown, the exit code and stderr are fed back into Gemini for automatic error diagnosis and self-healing.

### 5. dynamic output routing & safety
- **Inline Console Output**: Standard shell command outputs (`df`, `free`, `uptime`, `ip a`, etc.) render cleanly inside the console.
- **Floating Inspector Cards**: Tabular data, long outputs (> 25 lines), or explicit visual guides open in a centered floating Kitty window (`hypr-harness-floating`).
- **Native GUI Dialogs**: Spawns Wayland-native GTK dialogs via `yad` for visual forms and graphs without blocking or escaping bugs.
- **Safety Intercepts**: Protects against process flooding (loops spawning multiple windows/apps), fork bombs, or destructive deletions with interactive confirmation barriers.

### 6. tiered & synchronized memory
- **Rolling Context Buffer**: Retains conversation turns in `/tmp/hypr-spotlight.buffer.json` (auto-expires after 15 minutes of inactivity).
- **Cross-Interface Sync**: Any query or action performed in Spotlight or Voice is immediately synchronized into the Quake dropdown session on the next prompt.
- **Persistent Disk Audit Log**: Appends all past prompts and outcomes as JSON Lines to `~/.local/share/hypr-spotlight/history.jsonl`.

---

## system prerequisites

- **OS**: Arch Linux (or any Linux distribution running Hyprland under Wayland)
- **Compositor**: Hyprland (0.57+ with `hyprland.lua` or legacy `hyprland.conf`)
- **Runtime**: [Bun](https://bun.sh/) (v1.2+)
- **Terminal**: `kitty`
- **Recommended Utilities**:
  - `ffmpeg` (for voice capture & silence detection)
  - `wofi` (used for the Spotlight command bar UI)
  - `yad` (for native GTK wizard and form dialogs)
  - `fzf` (for terminal wizard fallbacks)
  - `libnotify` (`notify-send` for desktop alerts)

---

## repository structure

```text
~/.config/hypr/harness/
├── bin/
│   ├── hypr-spotlight       # Wofi Spotlight launcher script
│   ├── hypr-quake-toggle    # Quake slide-in dropdown toggle script
│   └── hypr-voice           # Push-to-talk voice recording & submission script
├── ui/
│   ├── style.css            # Dark pill floating CSS theme for wofi
│   └── wofi.conf            # Dynamic line configuration & window geometry
├── agent.ts                 # Gemini client, tool definitions & inspection loop
├── cli.ts                   # Spotlight CLI coordinator, session history & model switcher
├── quake_console.ts         # Quake TUI console, popup autocomplete & self-healing
├── vad_record.ts            # Voice Activity Detection streaming recorder
├── voice.ts                 # Multimodal audio transcription client
├── executor.ts              # Command runner, notification dispatcher & safety intercepts
├── config.ts                # Model negotiation wiring, pins & API key resolver
├── model_negotiation.ts     # Runtime model selection vs Gemini's models list (+ tests)
├── history.ts               # Rolling buffer and persistent SQLite/JSONL history handlers
├── install.sh               # One-step automated installer
├── package.json
├── tsconfig.json
├── .env.example             # Example environment configuration
├── LICENSE                  # WTFPL License
└── README.md
```

---

## setup & quickstart

### 1. one-step automated install (recommended)
clone the repository anywhere and run the installer — it does the linking, you do the watching:
```bash
git clone https://github.com/<your-user>/hypr-harness.git
cd hypr-harness
./install.sh
```
the installer automatically:
- Checks system dependencies (`bun`, `kitty`, `wofi`, `ffmpeg`).
- Links the repository into `~/.config/hypr/harness`.
- Generates a secure `~/.config/hypr/harness/.env` (mode `600`) if not already present.
- Links `hypr-spotlight`, `hypr-quake-toggle`, and `hypr-voice` into `~/.local/bin/`.

### 2. configure your API key
Edit `~/.config/hypr/harness/.env`:
```ini
GEMINI_API_KEY=AIzaSy...your_gemini_api_key_here
```

### 3. configure Hyprland

#### Hyprland Lua (`~/.config/hypr/hyprland.lua`):
```lua
local mainMod = "SUPER"

-- Rules for floating cards and quake dropdown
hl.window_rule({
    name = "hypr-spotlight-floating",
    match = { class = "hypr-harness-floating" },
    float = true,
    center = true,
    size = "700 450",
    focus_on_activate = true,
})

hl.window_rule({
    name = "hypr-quake-operator-rule",
    match = { class = "hypr-quake-operator" },
    float = true,
    size = "1280 400",
    move = "0 30",
    focus_on_activate = true,
})

-- Animation curve for smooth slide-in
hl.animation({ leaf = "specialWorkspace", enabled = true, speed = 5, bezier = "overshot", style = "slidevert" })

-- Keybindings
hl.bind(mainMod .. " + SPACE", hl.dsp.exec_cmd("~/.local/bin/hypr-spotlight"))
hl.bind(mainMod .. " + SHIFT + SPACE", hl.dsp.exec_cmd("~/.local/bin/hypr-voice"))
hl.bind(mainMod .. " + grave", hl.dsp.exec_cmd("~/.local/bin/hypr-quake-toggle"))
```

#### legacy Hyprland config (`~/.config/hypr/hyprland.conf`):
```ini
windowrule {
    name = hypr-spotlight-floating
    match:class = hypr-harness-floating
    float = yes
    center = yes
    size = 700 450
    focus_on_activate = true
}

windowrule {
    name = hypr-quake-operator-rule
    match:class = hypr-quake-operator
    float = yes
    size = 1280 400
    move = 0 30
    focus_on_activate = true
}

animation = specialWorkspace, 1, 5, overshot, slidevert

bind = SUPER, SPACE, exec, ~/.local/bin/hypr-spotlight
bind = SUPER SHIFT, SPACE, exec, ~/.local/bin/hypr-voice
bind = SUPER, grave, exec, ~/.local/bin/hypr-quake-toggle
```

reload Hyprland, so it notices its new toys:
```bash
hyprctl reload
```

---

## operating instructions

1. **Spotlight Launcher (`SUPER + SPACE`)**:
   - `check disk space` -> Opens an ephemeral floating card displaying `df -h`.
   - `model` -> Opens an interactive GTK table to pick the active Gemini model.
   - `history pacman` -> Shows past package commands run through the harness.
2. **Push-to-Talk Voice (`SUPER + SHIFT + SPACE`)**:
   - Tap once and speak naturally (e.g. *"Show my memory usage"*). It auto-detects when you finish speaking and executes immediately.
   - Or tap again to manually submit right away.
3. **Quake Dropdown Console (`SUPER + \``)**:
   - Type `/` for a live command dropdown (`/history`, `/model`, `/clear`, `/status`, `/help`, `/reset`, `/exit`).
   - Type `@` to autocomplete files and inject their contents directly into your query.
   - Run multi-step tasks continuously without opening extra windows.
   - If an error occurs, the console displays the failure and automatically retries with corrected logic.

---

## license

DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE (WTFPL). see [LICENSE](LICENSE) for details. the license is the documentation voice already; it needed no help.
