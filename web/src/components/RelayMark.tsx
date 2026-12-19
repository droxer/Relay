import { orbit, orbitViewBox } from "../lib/orbit";
import { ICON } from "./icons";

type RelayMarkProps = {
  className?: string;
  size?: number;
  tone?: "ink" | "brand";
};

export function RelayMark({ className, size = ICON.xl, tone = "ink" }: RelayMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={orbitViewBox}
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
      shapeRendering="geometricPrecision"
    >
      {orbit.map(({ name, color, d }) => (
        <path key={name} d={d} fill={tone === "brand" ? color : "currentColor"} />
      ))}
    </svg>
  );
}
