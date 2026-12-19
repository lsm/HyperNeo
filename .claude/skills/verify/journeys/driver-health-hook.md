# Driver health operation hook

Run the standalone and bundled commands in [driver health](driver-health.md).
The forced check must enter the operation while the scheduled read is held and
return the updated version. A missing operation hook must fail within five seconds
and release the held read so the helper exits. The slow browser check must remain
pending for twelve seconds before succeeding.
