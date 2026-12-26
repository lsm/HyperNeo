# Composer icon weight

Follow the composer frame journey to pair a browser and enable streaming voice.
Open /neo in light and dark at 1280px and 390px touch. Capture the empty bar,
focus the textbox, then type a draft without sending. Compare the same states
on the base and the change with the same palette.

For each visible icon, multiply the computed SVG stroke width by the scale
from getScreenCTM(). The 20px plus, 24px microphone and 18px send arrow
should each render at 1.8 CSS pixels. Check that the plus and mic match in
color and that focusing the box leaves its border transparent.
