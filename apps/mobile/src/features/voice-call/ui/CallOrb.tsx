import Svg, {
  Circle,
  Defs,
  Ellipse,
  G,
  Mask,
  Pattern,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import type { PocketCallStatus } from "./voiceCallStore";

export function CallOrb({
  size,
  status,
}: {
  readonly size: number;
  readonly status: PocketCallStatus;
}) {
  const muted = status === "muted" || status === "ended";
  const speaking = status === "speaking";
  const tint = muted ? "#ed858c" : speaking ? "#79e8ac" : "#9ae6fa";
  const core = muted ? "#f6c5c7" : speaking ? "#f8eebe" : "#eaffff";
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200" accessible={false}>
      <Defs>
        <RadialGradient id="lens" cx="43%" cy="35%" rx="65%" ry="68%">
          <Stop offset="0" stopColor={muted ? "#28181b" : "#182a2f"} />
          <Stop offset=".78" stopColor="#0c1216" />
          <Stop offset="1" stopColor="#151c20" />
        </RadialGradient>
        <RadialGradient id="field">
          <Stop offset="0" stopColor={core} />
          <Stop offset=".34" stopColor={tint} stopOpacity=".85" />
          <Stop offset="1" stopColor={tint} stopOpacity="0" />
        </RadialGradient>
        <Pattern id="led" width="5" height="5" patternUnits="userSpaceOnUse">
          <Circle cx="2.5" cy="2.5" r="1.6" fill="white" />
        </Pattern>
        <Mask id="matrix" x="0" y="0" width="200" height="200" maskUnits="userSpaceOnUse">
          <Rect width="200" height="200" fill="url(#led)" />
        </Mask>
      </Defs>
      <Circle cx="100" cy="100" r="93" fill="url(#lens)" stroke={tint} strokeOpacity=".28" />
      <G mask="url(#matrix)">
        <Circle cx="100" cy="100" r="90" fill={tint} opacity=".12" />
        <Ellipse cx="86" cy="98" rx="68" ry="65" fill="url(#field)" opacity=".46" />
        <Ellipse
          cx="117"
          cy={speaking ? 107 : 97}
          rx="47"
          ry="52"
          fill="url(#field)"
          opacity=".7"
        />
        <Ellipse cx="81" cy="93" rx="8" ry={muted ? 3 : 13} fill={core} />
        <Ellipse cx="116" cy="93" rx="8" ry={muted ? 3 : 13} fill={core} />
        <Ellipse cx="98" cy="120" rx={speaking ? 17 : 10} ry={speaking ? 9 : 3} fill={tint} />
      </G>
    </Svg>
  );
}
