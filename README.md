# AURELIUS PAY — Claude Code starter kit

## 1. Install the tools (once)
- Node.js 22 LTS, pnpm (`npm install -g pnpm`), Git, Docker Desktop
- Claude Code (macOS/Linux): `curl -fsSL https://claude.ai/install.sh | bash`
  (Windows PowerShell: `irm https://claude.ai/install.ps1 | iex`). Check with `claude --version`.
- Android Studio and/or Xcode later, for the mobile apps

## 2. Start the project
```
unzip aurelius-pay-starter.zip
cd aurelius-pay
git init && git add . && git commit -m "Spec and project rules"
claude
```
Claude Code reads `CLAUDE.md` automatically every session.

## 3. Build
Open `docs/BUILD_PLAN.md` and paste the prompts one phase at a time.

## What's in here
- `CLAUDE.md` — the rules Claude Code follows (stack, money rules, security rules)
- `docs/spec/` — your cahier des charges (PDF + text Claude can search)
- `docs/BUILD_PLAN.md` — phase-by-phase prompts
- `docs/decisions/README.md` — the DEC-01…DEC-20 register to fill in
