# Keep Neo’s auto-compact percentage across model picks

Run the [composer model menu journey](neo-composer-model-menu.md). Haiku has
no explicit percentage, so it inherits Sonnet’s 30%. Pick Haiku and reload.
Both viewport checks must read 30 from the saved Neo snapshot. A missing
percentage would make Global Settings display 90.

For the return trip, pick Sonnet again, reload and open Global Settings → Neo.
Check that Sonnet and Haiku both show 30%. A fallback with its own override
should still display its own percentage.
