# Cloudflare Workers host (interim)
Render suspended the service (billing). This Worker serves the same /health, manifests, registration JSON and the exact
x402 402 challenges (captured from this code with PUBLIC_BASE_URL=https://mintscope.rezamilani81.workers.dev).
Paid execution is NOT ported yet: a request carrying a payment answers 503 and the payment is never verified or settled.
Build: python3 -c "import json;open('worker.js','w').write(open('cf/worker.tpl.js').read().replace('__CAPTURES__',open('cf/captures.json').read()))"
