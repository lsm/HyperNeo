# Add a phone from the web drawer

Build the web bundle using the shared resource check and pinned Bun. Run the
isolated daemon and installed browser against a free port:

```sh
bash .claude/skills/verify/phone-join-web.sh 9488 /absolute/screenshot-directory
```

A synthetic paired browser opens Settings at `/`. On loopback, Add a phone
explains that an HTTPS address is needed and shows no QR. A synthetic HTTPS
proxy shows a QR encoding `hyperneo://join?a=<encoded HTTPS origin>` at desktop
and phone widths. The helper compares the image with a QR for that exact link,
checks drawer bounds, and saves screenshots and observed results. The QR has no
credential. The daemon, browser and synthetic proxy stop on exit.
