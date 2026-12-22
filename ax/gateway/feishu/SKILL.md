---
name: feishu
type: communication
description: Send Feishu messages and attachments through the PPM gateway.
c4:
  delivery: stdin
c4_capabilities:
  attachments: true
---

Use C4 to reply with the complete Feishu endpoint supplied on the message.
Use the bare chat ID for an authorized proactive send. For an unknown result,
check whether the message arrived before sending again.
