# Advanced tool settings preserve disabled skills

Use an isolated daemon and browser with synthetic session data. Create a session whose
legacy disabled skill IDs include an ID absent from the skill registry. Open Tools,
change the Claude Code preset under Advanced settings, and save. Read the session
back through its RPC and confirm the missing disabled skill ID is unchanged.

The save must succeed without starting a real provider or reading personal data.
