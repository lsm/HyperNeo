# Keypad Enter on a background menu

Run the [background window journey](desktop-delivery-mode.md#keys-for-a-window-behind).
With a person present and a menu open, each of `numpad_enter`, `KP-Enter`
and `NumPad Enter` must return `menu_key_requires_front` with
`dispatched: false`. The driver log must show neither a raise nor a key press.
