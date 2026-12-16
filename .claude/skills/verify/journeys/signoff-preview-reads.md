# Prepare a design sign-off card

Run the [design preview journey](plan-preview-revision.md). After the checker
passes, measure card preparation with 20,000 archived sessions. The first
direct todo, question or pull request read including the write transaction
incurs a modeled 350 ms delay.

Compare signoffMs before and after. Require zero direct reads including the
transaction, one open sign-off card after repeated refreshes, the current
revision and Markdown bytes in the preview, and exit 0.
