# Setting up the launcher's agents

For an agent, such as Claude Code or Codex, that a person has asked to set up or change the agents the Forge Bridge Launcher offers. The launcher's page gives the person a prompt that points here.

## What you edit

One file: `%USERPROFILE%\.forge-seat\agents.json`. Create it if it is not there. The launcher reads it at each start and never writes it. Do not edit `launcher.json` next to it, which the launcher rewrites, or anything in the launcher's own folder, which the next version replaces.

```json
{
  "agents": [
    { "name": "Sonnet", "model": "anthropic.claude-sonnet-5-6", "note": "Claude Sonnet 5.6" }
  ],
  "copilot": { "model": "claude-haiku-5-5" },
  "helper": { "model": "hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph", "fixModel": "hf.moonshotai/Kimi-K3.1-Pro:modal", "fixMode": "merge" },
  "keys": {
    "OPENAI_API_KEY": { "env": "C:\\path\\to\\.env" }
  }
}
```

[agents.example.json](agents.example.json) is the same file to copy from. Every part is optional.

- `agents`: the agents a person can choose to take a seat. Each seat is run by fast-agent, at the version `pin.json` names, with this package's server as its only MCP server.
  - `name`: the agent's name in the Forge lobby and in the launcher. 1 to 16 letters, digits and spaces, starting with a letter. In a pod of six the seats are `name 1` to `name 6`.
  - `model`: a fast-agent model string with its provider first, `provider.model`. Examples: `anthropic.claude-haiku-5-5`, `openai.<model>`, `google.<model>`, `openrouter.<vendor>/<model>`, `hf.<org>/<model>:<provider>`, `generic.<model>` for a local Ollama. [fast-agent's provider docs](https://fast-agent.ai/models/llm_providers/) list the providers and the options a string can carry.
  - `note`: optional, shown beside the name. A good place for the model's full name and its price.
- Two agents are always offered: `Haiku`, on `anthropic.claude-haiku-5-5`, and `DeepSeek`, on `hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph` through Hugging Face, which needs `HF_TOKEN`. An entry with either name replaces that one.
- `copilot.model`: the model for the copilot chat in the launcher window. It calls the Anthropic API directly, so this is an Anthropic model id with no provider in front, such as `claude-haiku-5-5`. A Codex copilot uses whatever Codex is set to.
- `helper.model`: the model of the helper that answers players in the lobby chat of a hosted game, written as an agent's model is. Without it the helper runs on `hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph`. The launcher does not ask for the helper's key: with no key on this PC, a game is hosted without a helper.
- `helper.fixModel` and `helper.fixMode`: on a known host, the model of the agent that fixes a bug the helper writes down, and how far it goes. `pr` opens a pull request, `merge` also merges it once CI passes, `ship` also publishes a prerelease of the server and moves the pin, and `off` fixes nothing. Without them: `hf.moonshotai/Kimi-K3.1-Pro:modal` and `merge`. `docs/launcher.md` says what a known host is.
- `keys`: where a key comes from, by the environment variable fast-agent reads it from.

## Keys

Do not ask the person to paste a key into your chat, and do not print, copy or write a key value anywhere.

fast-agent reads a provider's key from `<PROVIDER>_API_KEY`, for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` or `OPENROUTER_API_KEY`. The `hf` provider uses `HF_TOKEN`. `generic` needs none. For each agent the launcher looks, in this order:

1. The environment variable itself, if it is set when the launcher starts.
2. A `.env` file named in `keys`, as in the example. The file needs a line `NAME=value`, which may start with `export` and may quote the value. Use this when the person already keeps the key in a `.env` file. Check that the line is there by its name only. `keys` holds full file paths, never a key.
3. Otherwise the launcher asks the person for the key on its page the first time that agent plays, and keeps it encrypted for that Windows user. Going on without one starts the agent without a key, for a provider fast-agent is signed in to.

So with no `keys` entry nothing is missing: the person is asked once.

## Check your work

```
powershell -NoProfile -ExecutionPolicy Bypass -File "<this folder>\play.ps1" -Agents
```

It lists each agent with its model and where its key comes from, says what is wrong with the file, and ends with exit code 1 if anything is. It starts nothing and calls no model.

This check does not know whether a model exists. A wrong model id shows only when the agent makes its first move. Before you write one, look it up in the provider's current model list or documentation. Do not rely on memory for model ids.

## Tell the person

- What each model costs, from the provider's price page, before you add it. A seat calls its model at every pick and every decision in a game, and a pod has six seats.
- Which models you added and which key each one needs.
- That Haiku and DeepSeek V4.1 Flash have each played whole games through this launcher, as of forge-mcp-server 0.7.0-rc.18. Others should work if fast-agent supports them and they call tools well. A model released after the pinned fast-agent version may not be in its list of known models.
- That the new agents show on the launcher's page the next time it starts.
