# Hardware Errors — MCE / EDAC / RAS

Hardware-origin errors. Critical to separate from software bugs: the fix is
hardware (RMA, reseat, firmware), not code. Relevant to AMD/Intel server
platforms (incl. AMD FHC test environments).

## Signatures

```
mce: [Hardware Error]: Machine check events logged
mce: [Hardware Error]: CPU 12: Machine Check: 0 Bank 5: ...
mce: [Hardware Error]: TSC 0 ADDR ... MISC ...
mce: [Hardware Error]: PROCESSOR 2:0xa00f11 TIME ...
```

```
EDAC MC0: 1 CE memory read error on CPU_SrcID#0_Ha#0_Chan#1_DIMM#0 ...
```

```
[Hardware Error]: Corrected error, no action required.
[Hardware Error]: event severity: corrected
```

## MCE decoding

An MCE comes from a specific **bank**; the bank identifies the hardware unit:

| Bank (typical) | Unit |
|----------------|------|
| Load/Store, Data Cache | Core L1/L2 |
| Instruction fetch | Core front-end |
| L3 / Unified | Shared cache |
| Memory controller (UMC on AMD, iMC on Intel) | DRAM / DIMM |
| Link / Data Fabric | Interconnect |

Key fields:
- **Severity**: `corrected` (CE) → recovered, monitor for trends.
  `uncorrected`/`fatal` (UE) → caused or will cause a crash; serious.
- **ADDR** → physical address; with EDAC mapping → the failing DIMM.
- **Bank / IPID / SYND** (AMD SMCA) → which silicon block. Decode with
  `ras-mc-ctl --errors` or `rasdaemon` if available, or vendor MCE decoder.

## AMD SMCA specifics

Modern AMD (Zen/Turin) use **Scalable MCA**. Look for `IPID` and `SYND`:
- `IPID` encodes the HardwareID + McaType → the exact IP block (UMC, PCS, etc.).
- A vendor decoder (`rasdaemon`, `amd-mce`) translates these. In a log without
  a decoder, record the raw `Bank`, `IPID`, `SYND`, `ADDR` verbatim for
  follow-up.

## EDAC / DIMM errors

```
EDAC MC0: 1 CE memory read error on CPU_SrcID#0_Ha#0_Chan#1_DIMM#0
```
- `CE` = corrected (ECC fixed it). Track **rate**; rising CEs predict a failing
  DIMM.
- `UE` = uncorrected → data loss / crash → replace DIMM.
- The label (`Chan#1_DIMM#0`) is the physical slot to reseat/replace.

## BERT / APEI / GHES — firmware-first error records

When the platform handles an error in firmware before the OS (firmware-first
RAS), the kernel surfaces it through **APEI**:

- **BERT** (Boot Error Record Table): errors from the **previous boot** — i.e.
  what killed the machine last time. Printed early at boot. **Critical for
  diagnosing a crash that left no kernel oops** (e.g. an uncorrected error that
  triggered a firmware-initiated reset). If a node mysteriously rebooted, the
  BERT dump on the *next* boot often holds the cause.
- **GHES** (Generic Hardware Error Source): runtime firmware-first reports
  delivered via NMI/SCI/polling while the OS runs.

Both decode into **CPER** (Common Platform Error Record) sections.

### Typical BERT dump

```
BERT: Boot Error Record Table support is enabled.
BERT: Error records from previous boot:
[Hardware Error]: event severity: fatal
[Hardware Error]:  Error 0, type: fatal
[Hardware Error]:  fru_text: ProcessorError
[Hardware Error]:  section_type: general processor error
[Hardware Error]:   error_type: 0x04: micro-architectural error
[Hardware Error]:   proc. type: 0, isa: 0, error_type: 0x04
[Hardware Error]:  section_type: memory error
[Hardware Error]:   error_status: 0x0000000000000400
[Hardware Error]:   physical_address: 0x0000003f8a2c0000
[Hardware Error]:   node: 0 card: 0 module: 0 rank: 1 device: 3
[Hardware Error]:   DIMM location: CPU 0 Channel 1 DIMM 0
```

Runtime GHES looks the same but prefixed `{n}` and usually `corrected`:

```
{1}[Hardware Error]: Hardware error from APEI Generic Hardware Error Source: 1
{1}[Hardware Error]: event severity: corrected
{1}[Hardware Error]:  section_type: memory error
{1}[Hardware Error]:  physical_address: 0x...
```

### How to parse it

Read top-down and pull these fields:

1. **event severity** — the master verdict:
   - `corrected` → firmware recovered; monitor trend.
   - `recoverable` → OS may have killed only the affected process.
   - `fatal` → caused the reset/panic. **This is your root cause.**
2. **section_type** — which CPER section, tells you the failing domain:
   | section_type | Domain | Key fields to read |
   |--------------|--------|--------------------|
   | `general processor error` | CPU core | `error_type`, `proc. type`, `isa` |
   | `processor generic` / `IA32/X64 processor` | CPU | `error_type`, MSR/MCA dump |
   | `memory error` | DRAM/DIMM | `physical_address`, `node/card/module/rank`, `DIMM location` |
   | `PCIe error` | PCIe device | `requestor_id`/`port_type`, `aer_*_status` |
3. **physical_address** — for a memory section, the failing PA. Map to a DIMM
   via the printed `DIMM location` / `node:card:module:rank:device`, or with
   `ras-mc-ctl --layout` / `dmidecode -t memory` on a live system.
4. **error_type / error_status** — the bitmask describing the specific fault
   (scrub error, multi-bit ECC, address parity, etc.). Decode with the vendor
   RAS guide; record verbatim if no decoder.
5. **requestor_id / aer_*_status** (PCIe section) — the BDF and AER status of
   the offending device.

### BERT vs MCE — don't double-count

A single physical event can appear **both** as a BERT/GHES CPER record **and**
as an MCE bank entry (same `physical_address`). Correlate by address/timestamp
and report it as **one** fault, not two. BERT is the firmware's view; MCE is the
core's view of the same silicon event.

### GHES-in-NMI `ioremap_page_range()` deadlock (old kernels)

If a **hard/soft lockup** stack shows `ghes_copy_tofrom_phys` together with
`ioremap_page_range` / `vunmap_page_range` / `unmap_kernel_range_noflush`
(even as unreliable `?` frames — that specific quartet is a fingerprint, not
random residue), suspect the **pre-fixmap GHES bug**: the firmware-first GHES
NMI handler mapped the CPER record with `ioremap_page_range()` in NMI context.
`ioremap_page_range()` may **sleep / allocate a page-table level / take mm
locks** → it is **not NMI-safe** and can **deadlock** the CPU inside the NMI,
tripping the hard-lockup detector.

- Fixed upstream by:
  - `b39ab98e2f47` "Mark 'ioremap_page_range()' as possibly sleeping" (adds
    `might_sleep()`; names the ACPI APEI GHES driver), and
  - `4f89fa286f67` "ACPI / APEI: Replace ioremap_page_range() with fixmap"
    (the real fix — uses `FIX_APEI_GHES_NMI`/`FIX_APEI_GHES_IRQ` fixmap slots).
  Both are `Cc: stable` (v4.14/v4.15, Oct–Nov 2017).
- Confirm by reading the target's `drivers/acpi/apei/ghes.c`: **ioremap-based**
  path = missing fix; **fixmap/`__set_fixmap`** path = already fixed.
- This is a **kernel bug (missing backport)** *triggered by a real hardware
  error* (GHES only runs on a firmware-reported error) — recommend both the
  backport AND identifying the underlying error from `Hardware Error`/BERT/MCE.
- Common on RHEL-7-derived 3.10 vendor kernels (e.g. `*.tl2` TencentOS).

### Root-cause checklist (firmware-first)

1. BERT (last boot) or GHES (this boot)? BERT explains an unexplained reset.
2. `event severity` → corrected (monitor) vs fatal (acted/crashed).
3. `section_type` → CPU / memory / PCIe domain.
4. For memory: map `physical_address` + `DIMM location` to a slot → reseat/RMA.
5. For PCIe: map `requestor_id` (BDF) to the device; check AER status.
6. De-dupe against any matching MCE bank entry.
7. Recommend hardware/firmware action — not a code change.



1. Corrected or uncorrected? Corrected = monitor; uncorrected = act.
2. Which unit (bank/EDAC label)? Maps to DIMM, cache, core, or fabric.
3. Single event or a storm/trend? Storms → degrading hardware.
4. Correlate with stress test step (e.g. AMD FHC MaxCoreStim / memory test)
   and the affected socket/PPIN in the harness header.
5. Recommend hardware action (reseat/replace DIMM, RMA CPU, update
   firmware/microcode) — **not** a code change.

## Changelog
- v1: MCE banks, AMD SMCA IPID/SYND, EDAC CE/UE, corrected-vs-uncorrected.
- v2: BERT/APEI/GHES firmware-first records, CPER section parsing, BERT-vs-MCE de-dup.
- v3: GHES-in-NMI `ioremap_page_range()` deadlock signature + upstream fix
  (b39ab98e2f47 / 4f89fa286f67).
