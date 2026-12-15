// Authentic engraved physical PC hardware silhouettes (CPU LGA package, Dual-Fan PCIe GPU card,
// DDR DIMM heatspreader stick, M.2 2280 NVMe blade, and miniature GPU lease slice).
// Crisp technical-blueprint CAD geometry honoring Voltage's #ffffff data bays, #14161a ink,
// #d9480f Signal Orange alignment/thermal accents, #d4a02c gold pins, and sharp 0px corners.

import { createContext, useContext, type ReactNode } from "react";
import type { GpuApi } from "../liveTypes";

export const GpuApisContext = createContext<readonly GpuApi[] | undefined>(undefined);

const GOLD_PINS_H =
  "repeating-linear-gradient(90deg, #d4a02c 0px, #d4a02c 2px, #1e222a 2px, #1e222a 3.5px)";
const GOLD_PINS_V =
  "repeating-linear-gradient(180deg, #d4a02c 0px, #d4a02c 2px, #1e222a 2px, #1e222a 3.5px)";
const CPU_LGA_PADS =
  "repeating-linear-gradient(90deg, #d4a02c 0px, #d4a02c 2px, transparent 2px, transparent 5px)";
const HEATSINK_FINS =
  "repeating-linear-gradient(180deg, rgba(255,255,255,0.06) 0px, rgba(255,255,255,0.06) 1px, transparent 1px, transparent 4px)";

/** Crisp multi-blade axial cooling fan CAD SVG for the GPU shroud bay. */
function AxialFanSvg({ sizeClass = "w-[36px] h-[36px]" }: { sizeClass?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 36 36" className={`${sizeClass} shrink-0`} fill="none">
      {/* Shroud bezel ring */}
      <circle cx="18" cy="18" r="16.5" fill="#181b22" stroke="#454c5c" strokeWidth="1.2" />
      <circle cx="18" cy="18" r="14" stroke="#2c313c" strokeWidth="0.8" />
      {/* 7 swept axial fan blades */}
      <g stroke="#9aa3b2" strokeWidth="1.35" strokeLinecap="butt">
        <path d="M18 12.5 C21 8.5 25 6.5 29.5 9.5" />
        <path d="M22.3 14.6 C27.2 13.8 30.8 16.5 31.2 21.8" />
        <path d="M22.5 20.6 C25.8 24.4 25.5 29 21 31.8" />
        <path d="M17.2 23.5 C15.2 28.2 11 30.2 6.8 27.6" />
        <path d="M13.2 20.8 C8.5 21.8 5 18.8 4.8 13.8" />
        <path d="M13.6 15.2 C10.4 11.4 10.8 6.8 15.4 4.2" />
        <path d="M18.6 12.6 C19.8 8 22.8 5 26.8 6" />
      </g>
      {/* Center motor hub with subtle Signal Orange bearing accent */}
      <circle cx="18" cy="18" r="5.2" fill="#232832" stroke="#6c7486" strokeWidth="1" />
      <circle cx="18" cy="18" r="2.1" fill="#d9480f" />
    </svg>
  );
}

/** Tiny crisp NVMe controller IC emblem for the M.2 2280 thermal label bar. */
function ControllerIcSvg() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="w-[13px] h-[13px] shrink-0" fill="none">
      {/* IC pins along all 4 sides */}
      <path d="M5 1v2M8 1v2M11 1v2M5 13v2M8 13v2M11 13v2M1 5h2M1 8h2M1 11h2M13 5h2M13 8h2M13 11h2" stroke="#d4a02c" strokeWidth="1" />
      <rect x="3" y="3" width="10" height="10" fill="#262b36" stroke="#9aa3b2" strokeWidth="1" />
      <rect x="5" y="5" width="2" height="2" fill="#d9480f" />
    </svg>
  );
}

/**
 * Authentic stepped IHS + dark green-slate LGA substrate processor package:
 * - Outer dark PCB substrate with exposed gold corner fiducials, LGA edge contact teeth, socket notches, and Signal Orange Pin-1 mark.
 * - Brushed metallic IHS shoulder bezel with laser-etched model / socket / topology engraving.
 * - Recessed #ffffff silicon die bay for equal-row physical core boxes.
 */
export function CpuPackageShell({
  children,
  engraving,
  className = "",
  testId = "vital-cpu",
}: {
  children: ReactNode;
  engraving?: string;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      data-component-shape="cpu"
      className={`min-w-0 flex flex-col rounded-none ${className}`}
    >
      {/* Top LGA gold contact pad teeth */}
      <div
        aria-hidden="true"
        className="h-[3px] mx-4 shrink-0"
        style={{ backgroundImage: CPU_LGA_PADS }}
      />

      {/* Dark green-slate LGA PCB substrate frame */}
      <div className="relative flex-1 flex flex-col bg-[#1e3128] border-[1.5px] border-[#14161a] p-[5px] rounded-none">
        {/* Exposed gold PCB corner fiducial pads */}
        <span aria-hidden="true" className="pointer-events-none absolute top-[2px] left-[2px] w-[4px] h-[4px] bg-[#d4a02c]" />
        <span aria-hidden="true" className="pointer-events-none absolute top-[2px] right-[2px] w-[4px] h-[4px] bg-[#d4a02c]" />
        <span aria-hidden="true" className="pointer-events-none absolute bottom-[2px] right-[2px] w-[4px] h-[4px] bg-[#d4a02c]" />

        {/* Left & right LGA socket alignment notches */}
        <div
          aria-hidden="true"
          data-shape-feature="cpu-notches"
          className="pointer-events-none"
        >
          <span className="absolute -left-[1.5px] top-[34%] w-[4.5px] h-[11px] bg-white border-y-[1.5px] border-r-[1.5px] border-[#14161a] rounded-none" />
          <span className="absolute -right-[1.5px] top-[34%] w-[4.5px] h-[11px] bg-white border-y-[1.5px] border-l-[1.5px] border-[#14161a] rounded-none" />
        </div>

        {/* Classic Pin-1 orientation triangle in Signal Orange on bottom-left PCB corner */}
        <svg
          aria-hidden="true"
          data-shape-feature="cpu-pin1"
          viewBox="0 0 10 10"
          className="pointer-events-none absolute bottom-[2px] left-[2px] w-[9px] h-[9px] z-10"
        >
          <polygon points="0,0 0,10 10,10" fill="#d9480f" />
        </svg>

        {/* Brushed-silver metallic IHS (Integrated Heat Spreader) bezel with stepped retention wings */}
        <div className="relative flex-1 flex flex-col bg-[#e7ebf0] border border-[#14161a] p-[4px] rounded-none">
          {/* Stepped IHS retention wing shoulders */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-[2px] top-[24%] bottom-[24%] w-[3px] bg-[#cfd5de] border-y border-l border-[#14161a]"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -right-[2px] top-[24%] bottom-[24%] w-[3px] bg-[#cfd5de] border-y border-r border-[#14161a]"
          />

          {/* Laser-etched metallic IHS engraving strip */}
          {engraving && (
            <div className="flex items-center justify-between gap-2 px-1.5 pb-[4px] pt-[1px] min-w-0">
              <span
                data-testid="cpu-engraving"
                className="font-mono text-[9.5px] font-semibold tracking-[0.04em] text-[#2a2f38] truncate"
                title={engraving}
              >
                {engraving}
              </span>
              <span aria-hidden="true" className="shrink-0 flex items-center gap-[2px]">
                <span className="w-[3px] h-[3px] bg-[#9aa0ad]" />
                <span className="w-[8px] h-[3px] bg-[#b4bac6]" />
              </span>
            </div>
          )}

          {/* Recessed pure #ffffff silicon die core window */}
          <div className="flex-1 flex flex-col justify-between bg-white border border-[#14161a] px-2.5 py-2 rounded-none">
            {children}
          </div>
        </div>
      </div>

      {/* Bottom LGA gold contact pad teeth */}
      <div
        aria-hidden="true"
        className="h-[3px] mx-4 shrink-0"
        style={{ backgroundImage: CPU_LGA_PADS }}
      />
    </div>
  );
}

/**
 * Authentic dual-slot PCIe graphics card silhouette:
 * - Left full-height brushed steel I/O bracket with top L-flange screw tab, vent cutouts, and bottom tongue.
 * - Top-right 12VHPWR / 8-pin PCIe power connector block with gold pins.
 * - Matte-charcoal anodized aluminum shroud with laser-etched backplate engraving + Twin Axial Cooling Fan CAD bay.
 * - Recessed #ffffff VRAM die window + bottom stepped gold PCIe x16 edge connector & latch hook.
 */
export function GpuCardShell({
  children,
  engraving,
  className = "",
  testId = "vital-gpu",
}: {
  children: ReactNode;
  engraving?: string;
  className?: string;
  testId?: string;
}) {
  const gpuApis = useContext(GpuApisContext);
  const apiEngraving = gpuApis?.map((api) => api.toUpperCase()).join(" · ");

  return (
    <div
      data-testid={testId}
      data-component-shape="gpu"
      className={`min-w-0 flex items-stretch rounded-none ${className}`}
    >
      {/* Left brushed-steel PCIe rear I/O mounting bracket with L-flange screw tab & vent slots */}
      <div
        aria-hidden="true"
        data-shape-feature="gpu-bracket"
        className="w-[13px] shrink-0 flex flex-col items-end select-none"
      >
        {/* Top L-shaped chassis mounting flange with screw cutout */}
        <div className="w-[13px] h-[7px] bg-[#cfd5de] border-[1.5px] border-[#14161a] flex items-center justify-center">
          <span className="w-[4px] h-[3px] bg-[#14161a]" />
        </div>
        {/* Main steel I/O plate with horizontal DisplayPort / HDMI / exhaust vents */}
        <div className="w-[9px] flex-1 border-[1.5px] border-t-0 border-[#14161a] bg-[#dce0e7] flex flex-col justify-evenly items-center py-2">
          <span className="w-[5px] h-[2px] bg-[#1a1d24]" />
          <span className="w-[5px] h-[2px] bg-[#1a1d24]" />
          <span className="w-[5px] h-[3px] bg-[#1a1d24]" />
          <span className="w-[5px] h-[2px] bg-[#1a1d24]" />
          <span className="w-[5px] h-[2px] bg-[#1a1d24]" />
        </div>
        {/* Bottom case-slot alignment tongue */}
        <div className="w-[6px] h-[8px] mr-[1.5px] border-x-[1.5px] border-b-[1.5px] border-[#14161a] bg-[#cfd5de]" />
      </div>

      {/* Main GPU card assembly: top power block + charcoal shroud + bottom PCIe x16 gold edge connector */}
      <div className="flex-1 min-w-0 flex flex-col pt-[2px]">
        {/* Top-right 12VHPWR / 8-pin PCIe auxiliary power header with tiny gold pins */}
        <div aria-hidden="true" className="flex justify-end pr-4 h-[7px] shrink-0">
          <div className="w-9 h-full border-[1.5px] border-b-0 border-[#14161a] bg-[#242832] flex items-center justify-evenly px-1">
            <span className="w-[2.5px] h-[2.5px] bg-[#d4a02c]" />
            <span className="w-[2.5px] h-[2.5px] bg-[#d4a02c]" />
            <span className="w-[2.5px] h-[2.5px] bg-[#d4a02c]" />
            <span className="w-[2.5px] h-[2.5px] bg-[#d4a02c]" />
          </div>
        </div>

        {/* Matte-charcoal anodized aluminum shroud frame */}
        <div className="relative flex-1 flex flex-col bg-[#1a1d24] border-[1.5px] border-l-0 border-[#14161a] p-[4px] rounded-none">
          {/* Top laser-etched backplate shroud rail */}
          <div className="flex items-center justify-between gap-2 px-1.5 pb-[4px] pt-[1px] min-w-0">
            <div className="flex flex-1 items-center gap-1.5 min-w-0">
              <span className="inline-block w-[3px] h-[10px] bg-[#d9480f] shrink-0" aria-hidden="true" />
              <span
                data-testid="gpu-engraving"
                className="font-mono text-[9.5px] font-semibold tracking-[0.04em] text-[#e2e5ec] truncate"
                title={engraving || "PCIe 4.0 x16"}
              >
                {engraving || "DISCRETE GPU · PCIe 4.0 x16"}
              </span>
              {apiEngraving && (
                <span
                  className="shrink-0 whitespace-nowrap border-l border-[#d9480f] pl-1.5 font-mono text-[9.5px] font-semibold text-white"
                  title={`GPU APIs: ${apiEngraving}`}
                >
                  {apiEngraving}
                </span>
              )}
            </div>
            {/* Compact twin-fan emblem on small screens where side fan bay collapses */}
            <span aria-hidden="true" className="flex sm:hidden items-center gap-1 shrink-0">
              <AxialFanSvg sizeClass="w-[15px] h-[15px]" />
              <AxialFanSvg sizeClass="w-[15px] h-[15px]" />
            </span>
          </div>

          {/* Shroud interior: Left Twin Axial Cooling Fan CAD Bay + Right #ffffff VRAM Die Bay */}
          <div className="flex-1 flex items-stretch gap-[4px] min-w-0">
            <div
              aria-hidden="true"
              data-shape-feature="gpu-fans"
              className="hidden sm:flex w-[50px] shrink-0 bg-[#12151b] border border-[#303644] flex-col items-center justify-evenly py-1.5 px-1"
              style={{ backgroundImage: HEATSINK_FINS }}
            >
              <AxialFanSvg sizeClass="w-[38px] h-[38px]" />
              <AxialFanSvg sizeClass="w-[38px] h-[38px]" />
            </div>

            <div className="flex-1 min-w-0 flex flex-col justify-between bg-white border border-[#353942] px-2.5 py-2 rounded-none">
              {children}
            </div>
          </div>
        </div>

        {/* Bottom stepped gold PCIe x16 edge connector: x1 key segment + notch gap + x16 finger run + latch hook */}
        <div
          aria-hidden="true"
          data-shape-feature="gpu-pcie-pins"
          className="h-[8px] pl-3 pr-4 flex items-stretch shrink-0"
        >
          <div
            className="w-[24px] h-full border-[1.5px] border-t-0 border-[#14161a]"
            style={{ backgroundImage: GOLD_PINS_H }}
          />
          <div className="w-[6px] h-full" />
          <div
            className="flex-1 max-w-[172px] h-full border-[1.5px] border-t-0 border-[#14161a]"
            style={{ backgroundImage: GOLD_PINS_H }}
          />
          {/* PCIe slot retention latch hook */}
          <div className="w-[6px] h-[4px] border-r-[1.5px] border-b-[1.5px] border-[#14161a] bg-[#1e222a]" />
        </div>
      </div>
    </div>
  );
}

/** Crisp 12px monochrome fan emblem for compact GPU headers. */
export function GpuFanMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="w-[12px] h-[12px] shrink-0 text-[#353942]"
      fill="none"
    >
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="7" cy="7" r="1.4" fill="currentColor" />
      <path d="M7 2.2 C8.8 3.2 8.8 5 7.6 5.8" stroke="currentColor" strokeWidth="1.1" />
      <path d="M11.8 7 C10.8 8.8 9 8.8 8.2 7.6" stroke="currentColor" strokeWidth="1.1" />
      <path d="M7 11.8 C5.2 10.8 5.2 9 6.4 8.2" stroke="currentColor" strokeWidth="1.1" />
      <path d="M2.2 7 C3.2 5.2 5 5.2 5.8 6.4" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

/**
 * Authentic vertical-pinned DDR DIMM heatspreader stick (completely unmistakable from M.2 NVMe):
 * - Top notched dark anodized aluminum heatspreader comb with laser-etched DDR5 / MT/s / GB / 288-PIN DIMM silkscreen.
 * - Left & right motherboard DIMM latch retention notches along the white DRAM PCB body.
 * - Full-width bottom 288-pin gold edge connector split by the iconic off-center DDR key notch (~58%).
 */
export function RamDimmShell({
  children,
  engraving,
  className = "",
  testId = "vital-ram",
}: {
  children: ReactNode;
  engraving?: string;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      data-component-shape="ram"
      className={`min-w-0 flex flex-col rounded-none ${className}`}
    >
      {/* Top chamfered aluminum heatspreader fin teeth */}
      <div aria-hidden="true" className="flex items-end gap-[6px] px-3 h-[4px] shrink-0">
        <span className="h-full w-10 bg-[#1a1d24]" />
        <span className="h-full flex-1 bg-[#1a1d24]" />
        <span className="h-full flex-1 bg-[#1a1d24]" />
        <span className="h-full w-10 bg-[#1a1d24]" />
      </div>

      {/* Top dark anodized aluminum heatspreader bar with silkscreen spec engraving */}
      <div className="bg-[#1a1d24] border-[1.5px] border-b-0 border-[#14161a] px-2.5 py-[4px] flex items-center justify-between gap-2 min-w-0 rounded-none">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="inline-block w-[3px] h-[10px] bg-[#d9480f] shrink-0" aria-hidden="true" />
          <span
            data-testid="ram-engraving"
            className="font-mono text-[9.5px] font-semibold tracking-[0.04em] text-[#e6e9f0] truncate"
            title={engraving || "DDR · 288-PIN DIMM"}
          >
            {engraving || "DDR · 288-PIN DIMM"}
          </span>
        </div>
        <span aria-hidden="true" className="hidden sm:inline-flex items-center gap-[3px] shrink-0">
          <span className="w-[10px] h-[2px] bg-[#454c5c]" />
          <span className="w-[4px] h-[2px] bg-[#d4a02c]" />
        </span>
      </div>

      {/* Main horizontal DRAM PCB body with side retention-clip latch notches */}
      <div className="relative flex-1 bg-white border-[1.5px] border-[#14161a] rounded-none px-3 py-2 flex flex-col justify-between">
        <div
          aria-hidden="true"
          data-shape-feature="ram-notches"
          className="pointer-events-none"
        >
          <span className="absolute -left-[1.5px] top-1/2 -translate-y-1/2 w-[5px] h-[12px] bg-white border-y-[1.5px] border-r-[1.5px] border-[#14161a] rounded-none" />
          <span className="absolute -right-[1.5px] top-1/2 -translate-y-1/2 w-[5px] h-[12px] bg-white border-y-[1.5px] border-l-[1.5px] border-[#14161a] rounded-none" />
        </div>

        {children}
      </div>

      {/* Bottom full-width gold edge-connector pin row with iconic off-center DDR key notch (~58% from left) */}
      <div
        aria-hidden="true"
        data-shape-feature="ram-key-notch"
        className="h-[8px] mx-2 flex items-stretch shrink-0"
      >
        <div
          className="w-[58%] h-full border-[1.5px] border-t-0 border-[#14161a]"
          style={{ backgroundImage: GOLD_PINS_H }}
        />
        <div className="w-[9px] h-full" />
        <div
          className="flex-1 h-full border-[1.5px] border-t-0 border-[#14161a]"
          style={{ backgroundImage: GOLD_PINS_H }}
        />
      </div>
    </div>
  );
}

/**
 * Authentic M.2 2280 NVMe SSD blade (100% visually distinct from RAM: NO bottom pins, NO heatspreader comb):
 * - Left matte-black M.2 standoff collar with prominent semicircular mounting-screw cutout & copper solder pad arc.
 * - Top dark M.2 thermal label strip with Signal Orange copper-foil accent line, Controller IC emblem, and laser-etched NVMe specs.
 * - Recessed #ffffff NAND flash bay for the 1:1 GB <StorageCanvasMatrix />.
 * - Right protruding vertical M-key gold edge-connector tongue (short top key bank + notch gap + lower pin bank).
 */
export function NvmeStickShell({
  children,
  engraving,
  health = "ok",
  className = "",
  testId = "vital-disk",
}: {
  children: ReactNode;
  engraving?: string;
  health?: "ok" | "low" | "critical";
  className?: string;
  testId?: string;
}) {
  const borderColor =
    health === "critical" ? "#c81e1e" : health === "low" ? "#b45309" : "#14161a";

  return (
    <div
      data-testid={testId}
      data-component-shape="disk"
      className={`min-w-0 flex items-stretch rounded-none ${className}`}
    >
      {/* Left dark matte-black M.2 2280 mounting-screw standoff collar */}
      <div
        aria-hidden="true"
        className="relative w-[18px] shrink-0 bg-[#16191f] border-[1.5px] border-r-0 flex items-center justify-center overflow-visible"
        style={{ borderColor }}
      >
        {/* Prominent semicircular M.2 standoff cutout ringed by copper/brass solder plating */}
        <svg
          data-shape-feature="nvme-screw-notch"
          viewBox="0 0 16 32"
          className="pointer-events-none absolute -left-[2px] top-1/2 -translate-y-1/2 w-[16px] h-[32px]"
        >
          {/* White mask opening into the left edge */}
          <rect x="0" y="5" width="3" height="22" fill="#ffffff" />
          {/* Semicircular standoff cutout interior */}
          <path d="M 1.5 7 A 9 9 0 0 1 1.5 25 Z" fill="#ffffff" />
          {/* Copper/gold solder pad ring around standoff */}
          <path d="M 2 4.5 A 11.5 11.5 0 0 1 2 27.5" fill="none" stroke="#d4a02c" strokeWidth="2.2" />
          {/* Crisp PCB cutout edge */}
          <path d="M 1.5 7 A 9 9 0 0 1 1.5 25" fill="none" stroke={borderColor} strokeWidth="1.5" />
        </svg>
      </div>

      {/* Main M.2 2280 blade: Top copper-striped thermal label + Recessed #ffffff NAND flash bay */}
      <div
        className="flex-1 min-w-0 flex flex-col border-[1.5px] border-l-0 bg-white rounded-none"
        style={{ borderColor }}
      >
        {/* Top M.2 thermal label strip with 2px Signal Orange copper-foil accent line & Controller IC badge */}
        <div className="bg-[#16191f] border-b-2 border-[#d9480f] px-2.5 py-[4px] flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <ControllerIcSvg />
            <span
              data-testid="disk-engraving"
              className="font-mono text-[9.5px] font-semibold tracking-[0.04em] text-[#e6e9f0] truncate"
              title={engraving || "M.2 2280 · NVMe PCIe 4.0 x4"}
            >
              {engraving || "M.2 2280 · NVMe PCIe 4.0 x4"}
            </span>
          </div>
          <span aria-hidden="true" className="hidden sm:inline-block font-mono text-[8.5px] text-[#9aa3b2] shrink-0">
            NAND
          </span>
        </div>

        {/* Recessed #ffffff NAND flash bay */}
        <div className="flex-1 flex flex-col justify-between bg-white px-2.5 py-2">
          {children}
        </div>
      </div>

      {/* Right-edge protruding vertical M-key gold edge connector (NO pins on bottom edge) */}
      <div
        aria-hidden="true"
        data-shape-feature="nvme-mkey-pins"
        className="w-[9px] shrink-0 my-1.5 flex flex-col"
      >
        <div
          className="h-[16px] w-full border-[1.5px] border-l-0"
          style={{ borderColor, backgroundImage: GOLD_PINS_V }}
        />
        <div className="h-[7px] w-full" />
        <div
          className="flex-1 min-h-[24px] w-full border-[1.5px] border-l-0"
          style={{ borderColor, backgroundImage: GOLD_PINS_V }}
        />
      </div>
    </div>
  );
}

/** Miniature PCIe GPU slice wrapper for Remote GPU lease VRAM strips. */
export function MiniGpuSliceShell({ children }: { children: ReactNode }) {
  return (
    <div
      data-component-shape="gpu-mini"
      className="inline-flex items-stretch shrink-0 max-w-full rounded-none"
    >
      {/* Thin left mini brushed-steel I/O bracket */}
      <div aria-hidden="true" className="w-[5px] shrink-0 flex flex-col items-end">
        <div className="w-[5px] h-[2px] bg-[#14161a]" />
        <div className="w-[3.5px] flex-1 border border-t-0 border-[#14161a] bg-[#dce0e7]" />
      </div>
      {/* Mini card body + bottom PCIe gold fingers */}
      <div className="min-w-0 flex flex-col pt-[1.5px]">
        <div className="bg-white border border-l-0 border-[#14161a] px-1 py-0.5 rounded-none">
          {children}
        </div>
        <div aria-hidden="true" className="h-[4px] pl-1.5 pr-2 flex items-stretch">
          <div
            className="w-[11px] h-full border border-t-0 border-[#14161a]"
            style={{ backgroundImage: GOLD_PINS_H }}
          />
          <div className="w-[3px] h-full" />
          <div
            className="flex-1 max-w-[84px] h-full border border-t-0 border-[#14161a]"
            style={{ backgroundImage: GOLD_PINS_H }}
          />
        </div>
      </div>
    </div>
  );
}
