# Named machines in Neo and Settings

Follow [Remote daemon pairing](remote-daemon-pairing.md) with two fresh daemons.
The browser helper opens Neo before pairing and reads the stored system prompt
with `session.get`. It compares the named-machine sentence with both
`work.find` and `work.start` through `operations.describe`.

After the valid code is accepted, check `paired-daemon-guidance.png` at 390 pixels.
The confirmation must show the same sentence, including when to use SSH.
This checks the guidance a new user receives without saved preferences.
