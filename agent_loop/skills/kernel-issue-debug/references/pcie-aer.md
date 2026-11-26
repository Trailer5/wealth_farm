# PCIe AER error analysis (its own class)

Treat **PCIe AER (Advanced Error Reporting)** as a distinct problem class, separate
from generic MCE. AER errors surface three ways:

1. **Native OS-first / `pcieport` driver**: `pcieport 0000:xx:xx.x: PCIe Bus Error:
   severity=..., type=..., (Requester ID)` + `device [vvvv:dddd] error
   status/mask=0x...` + `[NN] <BitName>`.
2. **Firmware-first (FFM) via APEI/GHES/BERT**: CPER *PCIe error* section
   (`section_type: PCIe error`) inside a GHES/BERT record. Fatal severity here can
   drive `panic("Fatal hardware error!")` **by design** — see `hardware-mce.md`
   and Golden Rule below.
3. **`lspci -vvv`** snapshot of the AER capability (`Uncorrectable`, `Correctable`,
   `First Error Pointer`, `Header Log`).

> **Golden rule for this class:** an AER register is only meaningful **together with
> the identity of the device whose AER capability logged it**. The same bit means
> opposite things on the requester vs the completer. Always answer *"whose AER is
> this?"* before interpreting any bit.

---

## 1. AER register layout (what each field is)

Per-device AER capability (PCIe Extended Cap ID 0x0001):

| Reg | Meaning |
|-----|---------|
| Uncorrectable Error **Status** (`aer_uncor_status`) | which uncorrectable errors occurred |
| Uncorrectable Error **Mask** | which are masked (not reported) |
| Uncorrectable Error **Severity** (`aer_uncor_severity`) | per-bit: 1 = **Fatal**, 0 = Non-Fatal |
| Correctable Error Status / Mask (`aer_cor_status`) | correctable (auto-recovered) errors |
| **First Error Pointer** (in AER Cap Control) | bit index of the first logged error → tells you which error the **Header Log** belongs to |
| **Header Log** (4 DWORDs) | the TLP header associated with the First-Error, **only for error types that have an associated received TLP** (see §3) |
| Root Error Status / Error Source ID (root ports only) | which Requester ID sent the ERR_ message |

`severity = status & severity`: a bit set in **both** status and severity is a
**fatal** error → that is what escalates a GHES record to panic.

## 1.1 Uncorrectable status/severity bit map (PCIe Base)

| Bit | Name | Has Header Log? | Logged by |
|----:|------|:---------------:|-----------|
| 4  | Data Link Protocol Error | no | receiver |
| 5  | Surprise Down | no | downstream port (link partner vanished) |
| 12 | Poisoned TLP Received | **yes** | receiver of the poisoned TLP |
| 13 | Flow Control Protocol Error | no | receiver |
| 14 | **Completion Timeout (CTO)** | **no** (no completion arrived) | **the Requester** |
| 15 | Completer Abort | **yes** | the **Completer** |
| 16 | **Unexpected Completion** | **yes** | receiver of the stray completion |
| 17 | Receiver Overflow | no | receiver |
| 18 | **Malformed TLP** | **yes** (the bad received TLP) | receiver |
| 19 | ECRC Error | **yes** | receiver |
| 20 | Unsupported Request (UR) | **yes** | the **Completer** (target) |
| 21 | ACS Violation | **yes** | the port enforcing ACS |
| 22 | Uncorrectable Internal Error | no | the device itself |
| 23 | MC Blocked TLP | yes | multicast |
| 24 | AtomicOp Egress Blocked | yes | egress port |
| 25 | TLP Prefix Blocked | yes | port |

Correctable (informational, auto-recovered) — bit 0 Receiver Error, bit 6 Bad
TLP, bit 7 Bad DLLP, bit 8 REPLAY_NUM Rollover, bit 12 Replay Timer Timeout, bit
13 Advisory Non-Fatal, bit 14 Corrected Internal, bit 15 Header Log Overflow. A
storm of correctable Bad TLP/DLLP/Receiver Errors = a **marginal link** (signal
integrity) even if nothing is fatal.

Use `scripts/bitdiff.sh` mentality — never eyeball hex. `bit N = 2^N`. E.g.
`0x14000` = bit16 + bit14 = **Unexpected Completion + Completion Timeout**.

---

## 2. Requester vs Completer — the core of CTO analysis

Every PCIe transaction has a **Requester** (issues a Non-Posted request: memory
read, I/O, config, or non-posted write) and a **Completer** (returns the
Completion). Errors are logged asymmetrically:

- **Completion Timeout (bit 14)** is logged by the **Requester** — it sent an NP
  request and **no Completion came back** within the timeout window.
- **Unexpected Completion (bit 16)** is logged by **whoever receives** a Completion
  that matches no outstanding request (e.g. a *late* completion after the requester
  already gave up on the tag).
- **Completer Abort (bit 15)** / **Unsupported Request (bit 20)** are logged by the
  **Completer/target** — it received a request it could not or would not service.

### 2.1 Which end is at fault for a CTO — decision procedure

**Step A. Identify whose AER logged the CTO.**
- Native: the `pcieport`/`device [vvvv:dddd]` line names the BDF; the `(Requester
  ID)` in the message and the Header Log's Requester ID field name the requester.
- FFM/GHES: the CPER *PCIe error* section carries the `device_id`
  (segment/bus/dev/fn), `vendor_id/device_id`, and often the AER register block —
  that BDF is the agent that logged it.

**Step B. Map direction from the logging agent.**

| CTO logged in… | Meaning | "Non-responder" is… |
|---|---|---|
| an **endpoint** (e.g. GPU `92:00.0`) | the **endpoint was the Requester**; its outbound read/DMA got no completion | **upstream**: Root Complex / host memory path / an intermediate switch / a P2P target |
| a **Root Port** (host side) | the **host/RC was the Requester**; a config/MMIO read to the child device got no completion | the **downstream device** (it fell off / hung / link down) |

**Step C. Corroborate with symmetric errors — do NOT conclude from one end.**
A CTO tells you *"my request got no answer"*; it does **not** by itself say the
other end is broken, because the return path may have died near the requester.
Look for a matching partner error at the **other** BDF and same timestamp:
- Requester logs **CTO** + partner logs **Surprise Down / DPC triggered / UR /
  Completer Abort / Internal Error** → the **partner (completer/link)** is the
  culprit.
- Requester logs **CTO** but the whole rest of the fabric (root port, siblings,
  host) is **clean, no MCE, no other CTO** → the fault is almost always the
  **requester's own link/slot/power/device** (the return path broke locally),
  even though semantically "someone upstream didn't answer".
- CTO + **Unexpected Completion on the SAME device** → classic *late completion*:
  device requested, timed out, freed the tag, then the completion finally arrived
  → points to a **latency/return-path stall** (slow or briefly-hung completer, or
  a link hiccup), not a malformed packet.

**Step D. Rule out "illegal packet" explicitly.**
An *illegal / malformed* packet would set **Malformed TLP (18)**, **ECRC (19)**, or
**UR/CA** with a **non-zero Header Log**. If those are absent and Header Log is
all-zero, do **not** claim "device sent a bad packet" (see §3).

### 2.2 Header Log all-zero ≠ illegal packet

Header Log captures a TLP header **only** for error types that have an associated
*received* TLP (the "yes" rows in §1.1). **Completion Timeout has none** (nothing
was received), so its Header Log stays **zero**. Also, FFM/BIOS frequently does not
populate the Header Log in the CPER PCIe section (check the section's
`validation_bits` → *TLP Header valid*). Therefore all-zero Header Log is
**consistent with a CTO / with firmware not filling it**, and is **not** evidence
that any device emitted an illegal packet. A genuine illegal packet shows up as
**Malformed TLP / ECRC** with a **non-zero** header naming the offending Requester
ID.

---

## 3. Data-collection commands

```sh
# The offending endpoint's AER (status/severity/first-error/header log)
lspci -vvv -s <BDF>            | sed -n '/Advanced Error Reporting/,/^$/p'
lspci -vvv -s <BDF>            | grep -A25 -iE 'Uncorrectable|Correctable|First Error|Header Log|LnkSta|LnkCap'

# The UPSTREAM root port / switch of that endpoint (find via topology tree)
lspci -tvnn
lspci -vvv -s <upstream_port>  | grep -A25 -iE 'AER|Uncorrectable|Surprise|DPC|LnkSta'

# Live decoded AER from the kernel (native, non-FFM)
dmesg | grep -iE 'AER|PCIe Bus Error|Completion Timeout|Malformed|Unsupported Request|Surprise|DPC'

# On AMD hosts, correlate with IOMMU device-lost events
dmesg | grep -iE 'AMD-Vi|IO_PAGE_FAULT|COMPLETION_WAIT'

# Firmware-first record (CPER) — from vmcore or serial
crash> log | grep -iE 'GHES|CPER|section_type|severity|aer_'
# Raw APEI error records / BERT
ls /sys/firmware/acpi/tables/{BERT,ERST,HEST,EINJ} 2>/dev/null

# GPU-specific (if endpoint is NVIDIA and passed through / VFIO)
nvidia-smi -q | grep -iE 'Xid|Fallen|Bus|Link|ECC|Temperature'
lspci -vvv -s <BDF> | grep -iE 'LnkSta:|LnkCap:'   # link down/degraded (width/speed)
```

`LnkSta` showing a **degraded width/speed** vs `LnkCap` (e.g. `x16 → x1`, `16GT/s
→ 2.5GT/s`), or `(Downgraded)`, is strong evidence of a **physical link/slot**
problem behind a CTO/Surprise-Down.

---

## 4. Severity / category mapping

| Observation | Category | Confidence |
|---|---|---|
| Uncorrectable **Fatal** (status∧severity ≠ 0), esp. via GHES fatal | **Hardware / platform** — panic by design | confirmed |
| Uncorrectable **Non-Fatal** (UR/CA/UnexpComp), device recovered by AER/DPC | **Hardware / config** — degraded, investigate | likely |
| Correctable **storm** (Bad TLP/DLLP/Receiver Error) | **Marginal link** (signal integrity: reseat/cable/riser/retimer) | likely |
| CTO with **no** partner error anywhere, fabric otherwise clean | **Requester's own link/slot/device** | likely |
| CTO **+ partner Surprise Down/DPC/UR/CA/Internal** | **The partner (completer/link)** | likely→confirmed |
| Malformed TLP / ECRC with non-zero Header Log | The device named by the **Requester ID** in the header emitted a bad/corrupt TLP | likely |

## 4.1 GHES-fatal AER = hardware by design (cross-ref)

When an AER fatal error is reported firmware-first, `ghes_severity(CPER_SEV_FATAL)
= GHES_SEV_PANIC` (`drivers/acpi/apei/ghes.c`), the NMI path calls `__ghes_panic`
→ `panic("Fatal hardware error!")`. The kernel RIP at panic (e.g. inside
`svm_vcpu_run`/`stgi;jmp` after a VMEXIT) is merely the **NMI landing point** —
aligned, non-causal. The *real* fault data is the **AER register block + CPER
PCIe section**, not the RIP. Do not diagnose the CPU/kernel; decode the AER and
apply §2. See `hardware-mce.md` for the GHES panic path detail.

---

## 5. Recommended actions (branch by §4)

- **Fatal / device-lost / Surprise Down**: HW/platform escalation to the OEM +
  device vendor. Collect `lspci -vvv` (endpoint **and** upstream port), full
  CPER/BERT, `nvidia-smi -q` Xid/ECC/temp (for GPUs), serial number, VBIOS/FW,
  slot/riser/power. Reseat → reslot → replace the device; update VBIOS/driver/BIOS.
- **Marginal link (correctable storm)**: signal-integrity path — reseat card,
  swap riser/cable/retimer, check slot, try a different slot, update BIOS; consider
  forcing a lower link speed to confirm SI.
- **UR/CA**: often a driver/config issue (BAR not mapped, device in wrong power
  state, ACS/ATS misconfig, P2P not allowed) — check the completer's config and
  the driver, not necessarily bad silicon.
- **Direction still ambiguous**: explicitly state you need the **other end's** AER
  (upstream root port) to decide requester-vs-completer; do not guess.

---

## 6. Report requirements for this class

In the report (`report-template.md`):
- **§2 Conclusion** must name the **BDF + device (`vvvv:dddd`)**, the decoded bit
  names (bit index → name, `bitdiff.sh`-verified), fatal/non-fatal, and — for a
  CTO — **which end was the Requester and which end failed**, with the corroborating
  evidence (or an explicit "other-end AER not available, direction unconfirmed").
- Keep the raw AER hex, `lspci` lines, and CPER section **verbatim**; Chinese prose.
- Do **not** over-read the RIP on a GHES-fatal panic — say it is the NMI landing
  point.
