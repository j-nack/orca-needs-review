# Status Updater — an Orca plugin

Keeps the status of your Orca Work Board cards up to date while your agents work:

- **To Needs Review** when an agent is waiting on you, or its final reply hands you a decision, a question, finished work to look over, or a PR ready to merge.
- **Back to In Progress** within about a second when a new turn starts on that card.
- **To Done** when the latest reply confirms the work is closed out (for example, a merge you asked for is finished and nothing is left).

Routine status answers and acknowledgements stay out of the queue. A card you move by hand keeps its column until an agent on it starts a new turn; then it goes to In Progress, as above.

A small AI model (Qwen3.5, via llama.cpp) reads each finished reply **on your Mac**. Nothing is sent anywhere.

## Requirements

- macOS on Apple silicon (M1 or later)
- Orca 1.4.248 or later
- 3 to 6 GB of free disk space for the model (it checks before downloading)

## Install

```sh
orca plugin install j-nack/orca-status-updater
```

Orca lists what the plugin can do and asks you to approve it. Then open the **Status Updater** panel in the right sidebar and press **Download**. The plugin picks the model by memory:

| Your Mac's memory | Model | Download |
| --- | --- | --- |
| 24 GB or less | Qwen3.5 4B (Q4_K_M) | 2.7 GB |
| More than 24 GB | Qwen3.5 9B (Q4_K_M) | 5.7 GB |

You can override the choice in Settings → Plugins → Status Updater. Files come from the official [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) and [Hugging Face](https://huggingface.co/unsloth), and each is checked against a pinned SHA-256 fingerprint before use.

## How it works

The plugin's worker checks the board every 30 seconds while Orca is open, and again right after an agent starts or stops. It starts the model only when a reply needs reading and stops it after each check. On Macs with 24 GB or less, it uses a smaller context, low priority, and skips a check while macOS reports critical memory pressure.

**Settings**

- **Move cards**: turn off to run in preview mode. It logs what it would do without moving anything.
- **Model**: Auto, Small (4B) or Standard (9B).

**Files** live in `~/Library/Application Support/Orca Status Updater/`:

| File | What it holds |
| --- | --- |
| `decisions.jsonl` | Each decision with the card name, session id and reason (`review_needed`, `reply_needed`, `pending_merge`, `closed_out`, `no_action`...). Rotates at 5 MB. |
| `state.json` | Which turns it has already read, and which cards it put in Needs Review. |
| `runtime/`, `model/` | llama.cpp and the model file. |

Plugin logs: `orca plugin logs j-nack.status-updater`.

## Uninstall

```sh
orca plugin uninstall j-nack.status-updater
rm -rf ~/Library/Application\ Support/Orca\ Status\ Updater
```

## Develop

```sh
node --test test/
orca plugin validate .
orca plugin dev watch .
node scripts/evaluate.mjs --server <llama-server> --model <file.gguf>   # replays the labelled cases
```

## License

MIT. llama.cpp is MIT; the Qwen3.5 models are Apache 2.0.
