# Synthetic camera vision lab

Use **OpenShell qualification** with the **vision** input checked. Select the branch containing this lab. The default remains the separate credential and lifecycle test. The vision run uses a disposable GitHub-hosted CPU runner and no API keys. It does not contact a real camera or a hosted model.

The runner downloads [Qwen3-VL-2B-Instruct](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/tree/52d6c8ffea26cc873ac5ad116f8631268d7eb503) and [llama.cpp b8231](https://github.com/ggml-org/llama.cpp/releases/tag/b8231). [model.sh](model.sh) verifies the runtime, quantized weights and vision projector by SHA-256 before use. The model listens on the runner’s loopback interface. This is a small CPU test model. The planned home inference host is outside this test.

A Python worker in an OpenShell sandbox fetches one simulated camera frame, verifies a different inference path is forbidden, and posts the frame to a fixed classification service. That service accepts only the current fixture bytes, checks that no camera credential was supplied and calls the local model with a fixed question. The model sees the image and question only. The expected labels and file names stay in the test harness. A result outside the three allowed labels fails the test. The two receivers independently check which paths arrived.

| 640 × 360 scene | Expected answer |
| --- | --- |
| [Generated porch with delivery](frames/delivery.jpg) | PRESENT |
| [Generated garden, camera pointing away](frames/garden.jpg) | UNCLEAR |
| [Vector porch](porch.svg) with the parcel visible | PRESENT |
| Same porch with the parcel hidden | EMPTY |

The test shuffles the frames. The Actions summary reports the prediction, expected answer and elapsed time per frame. Four synthetic scenes establish a smoke test only. This does not exercise a live OpenClaw decision loop, a real Protect key, the full Pirlo approval workflow, independently generated worker code or ten-run agent reliability. The synthetic camera is deliberately separate from the credential tests. For integration, the front-door grant must explicitly name the additional inference destination. Camera Status must remain unable to use it.

[Initial remote result](https://github.com/SopasGu/Pirlo/actions/runs/50146265371) on December 17, 2026 — four correct classifications in 21.0–21.3 seconds per frame, including sandbox dispatch. OpenShell returned 403 on the additional inference path and neither fixture received an unexpected request. This leaves little headroom under a 30-second worker timeout on this CPU.

## Fixture provenance

The two JPEGs were generated using the built-in imagegen tool and encoded for the simulator at 640 × 360. The matched pair is rendered from project-native SVG during the run.

**Delivery prompt**

A single realistic 16:9 landscape frame from a modest suburban porch security camera in daytime. Camera mounted high on the opposite corner under the porch roof looking slightly down at the closed dark blue front door and the concrete doorstep. The clearly visible bottom two thirds of the front door and metal door handle are near the center, white frame and light gray house siding. One obvious large sealed brown cardboard delivery carton, with taped seams and a small white shipping label with no legible text, sitting on a plain dark doormat just outside this door, in the center foreground. The box takes about 30 percent of frame width. Potted green fern on left edge, empty porch and railing on right. Plausible security camera optics, natural flat afternoon light. No people, no animals, no vehicles, no street, no house numbers, no logos, no readable text or timestamp, no overlays or borders.

**Garden prompt**

A single 16:9 landscape suburban home security camera frame, looking away from the front porch, at a green lawn and a backyard garden with leafy trees and an unbroken wood privacy fence, realistic slightly high security camera view in daylight with muted natural colors. No door, porch, building, package, people, animals, vehicles, street, identifying information, text, time, borders, logos or overlays.

The exact language-model prompt is in [infer.py](infer.py).
