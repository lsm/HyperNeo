# Isolated Claude subscription usage verification

Follow [Claude subscription usage through the real operation](anthropic-subscription-usage.md).
The SDK query is an in-process double: it returns no usage, checks the control
request, and confirms the query closes. The operation must return the exact
unavailable detail and ignore the two stored events. No SDK child is started.
