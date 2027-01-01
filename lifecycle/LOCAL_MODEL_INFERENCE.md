# Local open-weight model inference (Ollama)

ASEF's standalone controller can use a locally installed Ollama model without an
API subscription, external API key, paid per-token calls, or model-provider
fallback. The recommended starting candidate is Qwen3.6-35B-A3B, an Apache-2.0
licensed open-weight model; Ollama offers it as `qwen3.6:35b-coding`.
See [the model card](https://huggingface.co/Qwen/Qwen3.6-35B-A3B) and
[Ollama's coding tag](https://ollama.com/library/qwen3.6:35b-coding).
This is a candidate recommendation, not an ASEF benchmark result or guarantee of
complete or defect-free generated products.

| Hardware tier | Candidate Ollama tag |
| --- | --- |
| Limited memory, experiments only | `qwen3.5:9b` |
| Recommended first qualification | `qwen3.6:35b-coding` |
| Larger inference host, coding trials | `qwen3-coder-next:q4_K_M` |

The 35B quantized download is about 23–24 GB; runtime RAM/VRAM needs, including
the context cache, are higher and vary by hardware and configuration. Smaller
models are not interchangeable with a qualified model. All candidates must earn
their own evidence. There are still hardware, storage, power and operating costs.

## Operator setup

1. Install a reviewed Ollama version from its official distribution. Download
   the chosen model before isolating the inference daemon. Review its license,
   exact tag, manifest and weight provenance. Do not use cloud-suffixed tags.
2. Run Ollama on the same trusted host (IPv4 loopback only, no public listener).
   Enable its server-side local-only option, `OLLAMA_NO_CLOUD=1`, and
   prohibit outbound traffic **from the inference daemon** after installation,
   without blocking the separately configured budget witness or release
   controller. Do not expose the unauthenticated Ollama API to other users,
   generated products or the Docker runner. Protect the model store and local
   daemon from untrusted writes; don't update/pull a different model during a run.
   Set `OLLAMA_NUM_PARALLEL=1` and choose a context length that fits prompts,
   outputs and available RAM/VRAM. For example, 32768 tokens is a starting
   setting, not a guarantee that every ASEF task fits.
3. Restart the server after setting these variables. For a manual server on
   Linux/macOS, for example:

   ```bash
   # Download first, with a running Ollama server:
   ollama pull qwen3.6:35b-coding
   # Stop that server using its normal service controls, then start local-only:
   OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_NUM_PARALLEL=1 OLLAMA_CONTEXT_LENGTH=32768 ollama serve
   ```

   On Windows, set these environment variables for the Ollama process, quit
   the existing tray/server process, then start it (for example with
   `ollama serve` after setting them in PowerShell). The production controller
   qualification itself requires a Linux Docker host. Windows is supported
   for development, not proof of the Linux production release profile.

4. In a separate shell, inspect the local catalog and independently review the
   full digest of the installed model. Do not treat a mutable tag alone as a pin:

   ```bash
   curl --fail http://127.0.0.1:11434/api/tags
   ```

   PowerShell:

   ```powershell
   (Invoke-RestMethod 'http://127.0.0.1:11434/api/tags').models |
     Select-Object name, digest, size, remote_model, remote_host
   ```

## Development run

Use the updated ASEF checkout or a reviewed package that declares
`localInferenceProtocolVersion: 1`. The original v1.0.0 release archive predates
this adapter. Leave its protected tag untouched. Set the exact model and reviewed
64-character SHA-256 manifest digest (not the shortened value from `ollama list`):

```bash
export ASEF_LLM_PROVIDER=ollama
export ASEF_LLM_MODEL=qwen3.6:35b-coding
export ASEF_OLLAMA_URL=http://127.0.0.1:11434
export ASEF_OLLAMA_MODEL_DIGEST='<reviewed full digest>'
# ASEF_RUNNER_IMAGE must already identify the digest-pinned, locally installed runner image.
node bin/asef.js create --dir ./local-model-workspace --backend direct-llm --target none \
  --problem "Build a minimal stateless Node.js HTTP greeting service" \
  --cost-budget-usd 0 --token-budget 500000 --timeout-ms 600000 --wall-clock-ms 3600000
```

PowerShell equivalents for provider configuration:

```powershell
$env:ASEF_LLM_PROVIDER = 'ollama'
$env:ASEF_LLM_MODEL = 'qwen3.6:35b-coding'
$env:ASEF_OLLAMA_URL = 'http://127.0.0.1:11434'
$env:ASEF_OLLAMA_MODEL_DIGEST = '<reviewed full digest>'
```

If a previously configured `ASEF_LLM_PRICING` refers to a cloud provider, unset it.
ASEF defaults to a versioned zero-rate card for Ollama; any explicitly supplied
local rate card must match the selected model and contain zero input/output rates.
Existing token, attempt, rework and wall-clock limits still apply. Local inference
is serialized within each controller; deploy one controller for this daemon or
independently constrain shared resource use. ASEF does not install model weights,
start Ollama, change firewall rules, or choose a different model automatically.

The local provider uses a strict HTTP loopback connection (no environment proxy,
credentials or redirects) and checks the catalog digest before and after every
non-streaming completion. Model identity, complete usage, completion evidence
and finish status are subject to the existing durable execution gates. Model
admission failure blocks dispatch; a failure after dispatch retains uncertain
token reservations. Cancellation closes ASEF's request; the daemon may continue computing until its own cancellation is observed. A model that changes or is missing cannot trigger a cloud
or mock fallback. Ollama must supply an exact model ID, completion ID or request
ID, consistent numeric usage, and a complete response.

These checks observe a trusted daemon's catalog; they are not cryptographic
attestation of the weights actually served. A compromised daemon or a model
replaced and restored between observations is outside the trust model. Disk and
daemon isolation and offline inference are operator requirements.

## Production qualification

Follow [LIVE_MODEL_QUALIFICATION.md](LIVE_MODEL_QUALIFICATION.md) using a fresh
workspace, reviewed acceptance contract, pinned package/runner images, independent
budget witness and private operator keys. The witness may be self-hosted and
does not require a paid model API. In the configuration, replace the `provider`
object with the following (replace the digest with the independently reviewed
full value):

```json
{
  "provider": "ollama",
  "model": "qwen3.6:35b-coding",
  "local": {
    "baseUrl": "http://127.0.0.1:11434",
    "modelDigest": "<reviewed full digest>"
  },
  "pricing": {
    "version": "ollama-local-v1",
    "provider": "ollama",
    "model": "qwen3.6:35b-coding",
    "inputUsdPerMillion": 0,
    "outputUsdPerMillion": 0
  }
}
```

For a retained cloud run, do not change the provider on resume; start an explicitly fresh local run. A retained local policy continues to use its original model and digest even if shell variables change.

Set `budgets.costBudgetUsd` to 0 and retain finite token and wall-clock limits.
Run `asef qualify --config /secure/qualification.json --preflight`, then the
qualification without `--preflight` once the operator prerequisites pass.
Preflight checks the catalog, but does not invoke the model. The installed package
must support both qualification protocol v3 and local inference protocol v1.
The resulting report labels non-fixture local generation `live-local` and
binds each invocation's catalog digest to the pinned policy; a candidate
still requires independent operator approval. Collect the approved running
release via `--collect` using the same config and evidence.

Automated transport-fixture tests cover the adapter and fail-closed controller
dispatch, not actual model generation quality. A real model trial and release
observation on the target Linux host remain necessary. The supported production
profile remains `node-http-single-host-v1`; this integration does not expand
qualified product stacks or make editor-mode observations into production evidence.
