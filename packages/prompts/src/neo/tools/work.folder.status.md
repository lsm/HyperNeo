---
id: work.folder.status
---
Read whether a worker's own checkout is clean: ref is the worker's ref. state is clean, leftovers (up to 20 paths and the full count of uncommitted, untracked and ignored files), gone, not_git, or not_owned when the daemon did not create the folder for this worker. Claude's own untracked settings file is not counted. It reads on the worker's daemon and changes nothing.
