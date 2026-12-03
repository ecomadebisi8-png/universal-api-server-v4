"""Example: use the Universal API Server from Python in ~20 lines.

Run:  python examples/python-usage.py
Needs the Python SDK:  pip install -e ~/uas-python
"""

import os

from uas import UAS

uas = UAS(base_url=os.environ.get("UAS_BASE_URL"))

login = uas.login(
    email=os.environ.get("UAS_EMAIL", "me@example.com"),
    password=os.environ.get("UAS_PASSWORD", "StrongPass123!"),
)
print("logged in as:", uas.me()["email"])

item = uas.create_item(name="example-note", source="python-example")
item_id = (item.get("item") or {}).get("id") or item.get("id")
print("created item:", item_id)

reply = uas.ai_chat(messages=[{"role": "user", "content": "Say hi in five words"}], stream=False)
print("AI says:", reply["response"])

uas.delete_item(item_id)
print("cleaned up — done")