# Security Policy

## Supported Versions

Security fixes are provided for the latest released version of Lumex.

| Version | Supported |
| ------- | --------- |
| 2.x     | Yes       |
| < 2.0   | No        |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Use GitHub's **Private Vulnerability Reporting** on this repository:
- Go to the **Security** tab → **Advisories** → **Report a vulnerability**.

When reporting, please include:
- A clear description of the issue and affected component (Electron main/renderer, Windows AppContainer or macOS Seatbelt sandbox, ingest/remux pipeline, DLNA proxy, or sync server).
- Steps to reproduce or a minimal proof of concept.
- Your OS, Lumex version, and relevant dependency versions (`rclone`, `mpv`, `ffmpeg`).

## Scope & Threat Model

See [docs/reference/media-safety.md](docs/reference/media-safety.md) for Lumex's trust boundaries, sandboxing guarantees, and non-goals.
