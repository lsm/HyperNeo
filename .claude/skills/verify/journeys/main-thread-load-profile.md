# Main-thread load profile

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/main-thread-load-profile.ts` with a fresh scratch evidence directory.
The daemon boots on a synthetic database of 300,000 messages in 200 sessions, 200,000 completed jobs and 5,000 Spaces. It then issues nine common requests three times, concurrently, while sampling the event loop every 10 ms and timing every main-thread statement.
Read the printed worst block, the count of blocks over 250 ms and 1 s, each request's slowest latency and the slowest main-thread statements. The journey fails when the loop blocks for 250 ms or more.
