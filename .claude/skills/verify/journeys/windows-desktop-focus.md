# Verify visible focus on Windows

Run the [native field journey](windows-desktop-input.md) in the signed-in
user's unlocked console session. An SSH shell can run in session 0 even
while the desktop is open. Check that the runner and Explorer have the
same session ID before starting. Use only the disposable WPF window.

In a scratch copy of the portable control runner, save the image from
each successful `get_window_state` in the input loop. After the text echo,
read the same window once more before ending the todo. For each read,
decode the image block's base64 `data` as PNG. Check the window title
before sharing any image. Never capture the whole screen.

1. Before the click, confirm that the approved window list contains only
   the fixture process and that the Edit field is empty.
   ![Empty field](../evidence/windows-desktop-input/before.png)
2. After the click, look for the focus border while the field is still
   empty. Its color depends on the Windows theme.
   ![Focused field](../evidence/windows-desktop-input/focused.png)
3. After typing, confirm that the visible text and the fixture's echo
   both say `proof`.
   ![Text in the focused field](../evidence/windows-desktop-input/typed.png)

Require zero unapproved clicks and a refused read after the todo ends.
Discard the run if the window changes or the session locks during capture.
