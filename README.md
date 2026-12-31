# AS4

**A meta-language that compiles natural language into runnable code file(s) within a file structure.**

Write what a module should do - plain English and/or pseudocode - in a `.as4` file. AS4 compiles each declaration into a finished,
runnable source file in the target language.


```
my-app/
├── as4.config.json
├── index.as4              → index.js
└── src/
    └── lib/
        ├── log.as4        → log.js
        └── store.as4      → store.js
```

## Why?

LLMs can already take your input prompt and output correct code in any language. This makes it a natural language compiler. Where they fall short are things like architectural decisions, file organization, storage, talking to APIs, scoping work, organizing the overall app, and the problem of 1-shot/agentic tasks being too additive, requiring explicit instructions to scope work - often reinventing wheels or mangling code you were previously happy with.

Instead of working around these drawbacks, you can architect the work itself, so that many different independent model instances can iterate on narrowly scoped tasks and files in place, while still having full context of relative file imports (LLMs typically struggle with this), what objects are in scope, and by keeping it focused on a single task.

In terms of software maintenance - instead of having a long-running chat with a bot (the current status quo for LLM-based development), you get to be a developer again. With AS4, we get separation of concerns back, we get *coding in files* back, and IMO it's the ideal interface for the human-in-the-loop because it keeps you in charge of the overall architecture, while sub-tasking out LLM(s) to implement features, rather than having an LLM drive everything and trying to keep up.

**One `.as4` in, one code file out.**

`now.as4`:

```as4
# any

A terminal command that outputs the date and time
```

compiles to `now.sh`:

```bash
#!/bin/bash
# <!NEW FILE>
# NAME: Date & Time
# TYPE: CLI Tool
# PURPOSE: Outputs the current date and time.
# FILE_PATH: now.sh
# DEPENDENCIES: -
# ENVIRONMENT: Shell (bash)
# NOTES: -

date

# <!END OF FILE>
```

Compilation is all-or-nothing, like a test suite: every `.as4` must compile for
the build to pass. If a declaration can't become working code - a PayPal button
with no client ID, an email endpoint with no SMTP credentials - AS4 refuses with
`❌ Insufficient Declaration`. In **strict mode** it assumes nothing major, and 
will throw more readily.

---

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Quickstart](#quickstart)
- [Writing `.as4` files](#writing-as4-files)
- [Strict mode](#strict-mode)
- [Examples](#examples)
- [Projects & dependencies](#projects--dependencies)
- [CLI reference](#cli-reference)
- [Configuration](#configuration)
- [Backends](#backends)
- [Errors & exit codes](#errors--exit-codes)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## Requirements

- **Node.js ≥ 18** (uses the built-in `fetch`; zero npm dependencies)
- An LLM backend: **[Ollama](https://ollama.com)** running locally (default), or any OpenAI-compatible API
- At least one code-capable model, e.g. `ollama pull qwen2.5-coder:14b`

## Install

Installs straight from this repo:

```bash
npm i -g github:bennyschmidt/as4
```

`as4` is now on your PATH.

```bash
as4 --version                          # verify
npx github:bennyschmidt/as4 index      # or run once without installing
npm i -g github:bennyschmidt/as4       # re-run to update to latest
npm rm -g as4-lang                     # uninstall
```

Pin a tag, branch, or commit with `#`:

```bash
npm i -g github:bennyschmidt/as4#v1.0.0
```

## Quickstart

```bash
mkdir my-app && cd my-app
as4 init        # writes as4.config.json + a starter index.as4
as4 index       # compile ./index.as4 and its dependency tree
```

```
Compiling index.as4...
✅ Compiled successfully to Bash → index.sh
------------------------------
✅ Build succeeded (1/1 files).
```

Or write your own — `hello.as4`:

```as4
# any

Hello World:
  target: Bash
  Print "Hello, world!"
```

```bash
as4 hello       # → hello.sh
./hello.sh      # Hello, world!
```

## Writing `.as4` files

A file is a **header** (lines starting with `#` at the top) plus a **declaration**
(everything else). The declaration should declare or imply:

1. The app or module's name / description
2. The compile target
3. What it does

Syntax is intentionally loose: Essentially, anything an LLM would reliably understand.
Whether a file compiles depends on the *clarity of the information*.

### Header directives

The first free-form header line defines the model. Specs are fuzzy-matched
against the `models` list in `as4.config.json`.

Key-value directives can appear on any header line:

| Directive | Effect |
| --- | --- |
| `# target: Ruby` | Force the compile target |
| `# strict` | Strict mode for this file |
| `# model: qwen2.5-coder:32b` | Explicit model |
| `# output: weird-name.rb` | Override the output filename |
| `# endpoint: http://host:8000/chat` | Per-file OpenAI-compatible endpoint |

An unsatisfiable model spec is `❌ Model Error`.

## Strict mode

Off by default. Enable per-file (`# strict`, or a bare `strict mode` line in the
body), per-project (`"strict": true` in config), or per-run (`as4 . --strict`).

| | Loose (default) | Strict |
| --- | --- | --- |
| Missing target | Inferred from context | ❌ Insufficient Declaration |
| Missing copy / names | Invented sensibly | ❌ Insufficient Declaration |
| Unspecified data sources | Mocked (in-memory fixtures, etc.) | ❌ Insufficient Declaration |
| Vague requests ("Typical SaaS app") | Compiled with assumptions | ❌ Insufficient Declaration |
| Hard credentials (PayPal, SMTP, SMS, LLM keys, cloud) | ❌ **Always required** | ❌ **Always required** |

Some things can never be guessed or mocked in either mode: Payment provider
keys, email/SMTP transport config, SMS gateways, LLM API keys, cloud credentials.
Public demo keys and key-less APIs (NASA `DEMO_KEY`, open-meteo,
jsonplaceholder) count as sufficient configuration (and may be assumed in loose mode).

Of course, store secrets in an `.env` file or through some other secure method.

Assumptions made in loose mode are recorded in the generated file's `NOTES` file bookend.

## Examples

```as4
# qwen 3.5 9b
My Cool 3D Helicopter Demo:
  WASD movement
  Orbit controls
  Black chopper
  Icy mountain landscapes
  Runs in browser
```
✅ Compiled successfully to JavaScript

```as4
# qwen or mistral idc
Typical SaaS app
```
✅ Compiled successfully to JavaScript — in strict mode this fails: nothing is
declared, so everything would be assumed.

```as4
# *
crm
```
✅ Compiled successfully to Ruby

```as4
# best available
CLI lib for controlling PC lights
```
✅ Compiled successfully to Bash

```as4
# parent model

Sidebar:
  * is animated
  * hidden by default
  * is half the whole page width and on mobile it's full width
  * uses existing styles and classNames

React latest
```
✅ Compiled successfully to React → `sidebar.jsx`

```as4
# any 12b+ model

App {
  target: HTML
  Header {
    style: "pink and fluffy"
  }
  Main {
    animate: "card flip"
    on click: animate
    "Main content"
  }
  Donate {
    PayPal button
  }
}
```
❌ Insufficient Declaration: PayPal client ID and secret required.

```as4
# localhost:8000/chat

Print shop booking form for black and white

This is 1 page of the whole site

Collect: Name, email, phone (optional), qty, weight, payment, deadline
```
❌ Insufficient Declaration: Payment configuration with API key and/or client
secret required.

```as4
# best

Contact form API endpoint "/v1/contact" that accepts { firstName, lastName, emailAddress } and dispatches an automated thank you email
```
❌ Insufficient Declaration: Email transporter configuration required.

Add the credentials and it compiles:

```as4
# best

Contact form API endpoint "/v1/contact" that accepts { firstName, lastName, emailAddress } and dispatches an automated thank you email.

use:
bob@example.com
App password: 44f33g
it's SMTP (gmail)
Display name: "AmeriCorp"
Subject line: "We have received your submission" and just add some nice body text
```
✅ Compiled successfully to Node.js

## Projects & dependencies

Lay out a project normally and put `.as4` files where the code should live.
Output is written **in place**, with the target language's extension:

```
my-app/
├── as4.config.json
├── index.as4              → index.js
└── src/
    └── lib/
        ├── log.as4        → log.js
        └── store.as4      → store.js
```

`index.as4` references its dependencies by path:

```as4
# best available

Kanban API:
  target: Node.js
  Express app wiring the routes
  use: src/lib/log, src/lib/store
```

- Dependencies are discovered from the declaration (LLM plan + path scan) and
  compiled **LIFO** - deepest first, so a dependency is always compiled before
  the file that uses it. Directory references expand to every `.as4` inside.
- Each generation prompt is prefixed with the **compiled dependency files** and
  the **declarations of parent files** that will import it, so relative import
  paths and APIs line up.
- Circular dependencies are rejected with `❌ Dependency Error`.

## CLI reference

| Command | Description |
| --- | --- |
| `as4 index` | Compile `./index.as4` + its dependency tree |
| `as4 <name\|file\|dir>` | Compile a file (`.as4` extension optional) or every `.as4` in a directory |
| `as4 .` | Compile every `.as4` in the project |
| `as4 init` | Scaffold `as4.config.json` + a starter `index.as4` |
| `as4 --help` / `as4 --version` | Usage / version |

| Flag | Description |
| --- | --- |
| `--strict` | Strict mode for the whole run |
| `--model <name>` | Force one model for every file |
| `--provider <ollama\|openai>` | Backend type |
| `--host <url>` | Ollama host (default `http://localhost:11434`) |
| `--cache` | Skip files whose output is newer than their `.as4` |
| `--dry-run` | Sufficiency check only |
| `--no-verify` | Skip best-effort syntax verification |
| `--timeout <ms>` | Per-request LLM timeout |
| `--verbose` | Show model selection and repair attempts |

## Configuration

`as4 init` writes an `as4.config.json` with the defaults. AS4 walks up from the
working directory to find it; its directory is the project root (all bookend
`FILE_PATH`s are relative to it).

```json
{
  "provider": "ollama",
  "ollama": { "host": "http://localhost:11434" },
  "openai": {
    "baseUrl": "https://api.openai.com/v1",
    "apiKeyEnv": "OPENAI_API_KEY",
    "model": "gpt-4o-mini"
  },
  "models": [
    { "name": "qwen2.5-coder:7b", "size": 7 },
    { "name": "qwen2.5-coder:14b", "size": 14 },
    { "name": "qwen2.5-coder:32b", "size": 32 },
    { "name": "qwen3:8b", "size": 8 },
    { "name": "mistral:7b", "size": 7 },
    { "name": "llama3.1:8b", "size": 8 },
    { "name": "deepseek-coder-v2:16b", "size": 16 },
    { "name": "codellama:13b", "size": 13 }
  ],
  "defaultModel": null,
  "strict": false,
  "temperature": 0.15,
  "timeoutMs": 240000,
  "retries": 2,
  "repairs": 1,
  "verify": true,
  "cache": false,
  "contextCharBudget": 24000,
  "ignore": ["node_modules", ".git", "dist", "build", "coverage", ".next", ".cache"],
  "extensions": {}
}
```

- **models** — your preference list for fuzzy directives. Only models actually
  installed on the backend are eligible. `size` is optional (parsed from the
  name); add `"rank"` to override size-based ordering for `best`.
- **repairs** — syntax-repair round trips when verification fails.
- **contextCharBudget** — max chars of compiled-import/parent context per prompt.
- **extensions** — per-language output extension overrides, e.g.
  `{ "react": ".js" }` (default React output is `.jsx`).

## Backends

**Ollama (default)** — local or remote:

```bash
ollama serve
as4 . --host http://192.168.1.50:11434
```

**OpenAI:**

```bash
export OPENAI_API_KEY=sk-...
as4 . --provider openai --model gpt-4o-mini
```

**LM Studio / llama.cpp / vLLM** — any OpenAI-compatible server:

```json
{
  "provider": "openai",
  "openai": { "baseUrl": "http://localhost:1234/v1", "model": "local-model" }
}
```

…or per file, with no config at all:

```as4
# endpoint: http://localhost:8000/chat
```

API keys are read from `apiKeyEnv` (default `OPENAI_API_KEY`) or `AS4_API_KEY`.

## Errors & exit codes

```
❌ Insufficient Declaration
❌ Model Error
❌ Dependency Error
```

- **Insufficient Declaration** - The file can't become runnable code. Declare
  the missing piece (credentials, target, copy) or loosen strict mode.
- **Model Error** - Backend unreachable, no matching model, or unusable model
  output after retries/repairs.
- **Dependency Error** - Circular imports, or a dependency failed to compile.

| Exit code | Meaning |
| --- | --- |
| `0` | Every file compiled |
| `1` | One or more files failed (all independent files still run, test-suite style) |
| `2` | Usage or configuration error |

## How it works

1. **Credential gates** - Deterministic checks for hard requirements (payment,
   SMTP, SMS, LLM keys, cloud). Never delegated to the model, so even a small
   model can't "compile away" a missing secret.
2. **Analysis** - The LLM returns a JSON plan (name, type, purpose, target,
   dependencies, assumptions) plus a sufficiency verdict, using Ollama's
   `format: "json"` mode.
3. **Dependency graph** - Plan references + a path scan, resolved against the
   real project tree; LIFO post-order compilation; cycle detection.
4. **Generation** - Prompt prefixed with compiled imports and parent
   declarations; the model outputs raw code only.
5. **Verification** - Best-effort syntax checks (`node --check` with an ESM
   retry, `bash -n`, `ruby -c`, Python `compile`) with one repair round trip.
6. **Output** - Bookends added, file written in place, `.sh`/`.py` made
   executable, suite summary printed.

## Troubleshooting

- **`Model Error: Ollama not reachable`** - start it with `ollama serve`, or
  point `--host` / config at the right machine.
- **`No available model matches "# ..."`** - `ollama pull` a matching model, or
  edit the `models` list in `as4.config.json`.
- **Cryptic fetch/AbortController errors** - you're on Node < 18. Upgrade.
- **Generated code fails syntax check** - use a bigger/coder-tuned model
  (`# any 12b+ model`), and `--verbose` to watch repair attempts.
- **Recompiling everything is slow** — `as4 . --cache` skips up-to-date files.
- **Strict mode fails everything** - that's the point: declare targets, copy,
  and credentials, or drop `--strict` and let AS4 take liberties.

## License

MIT
