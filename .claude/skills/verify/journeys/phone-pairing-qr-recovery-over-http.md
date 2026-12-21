# Find QR pairing from plain HTTP

Run an isolated daemon with no relay account and the web bundle from the
tree under verification. Allow a synthetic host name and map it to the
loopback listener in the test browser. Run with pairing v2 off and on.

1. Open Settings → Devices over plain HTTP at the synthetic host name.
2. Click Start pairing. Confirm that a typed code appears and that the
   page makes zero QR requests.
3. Confirm the page says QR pairing requires pairing v2 and explains how
   to open it over HTTPS or on the daemon's computer when Relay is connected.

Record the number of codes, QR requests, recovery hints and the daemon exit
status. Mask the typed code in screenshots.
