#!/bin/sh
# Local helper: copy client/ into www/ (the GitHub Action does this automatically on push).
cd "$(dirname "$0")/.." && cp -a client/. www/ && echo "www/ is now identical to client/"
