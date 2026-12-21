# Use a typed code when the phone cannot scan

Build this checkout's web bundle. Use the isolated daemon and local HTTPS
proxy setup from [relay enrollment QR](relay-enrollment-qr.md), with
`HYPERNEO_PAIRING_V2=on` and no relay account token or relay origin.

1. Open Settings → Devices over HTTPS and click Start pairing.
2. Confirm there is one pairing QR and no relay label.
3. Click Pair by address. Confirm the QR disappears and the HTTPS address and
   typed pairing code appear.
4. Confirm that the original ticket's `/pair2/status` is `cancelled`.

Record the QR, cancellation and code counts and the daemon exit status.
Mask the QR and typed code in screenshots.
