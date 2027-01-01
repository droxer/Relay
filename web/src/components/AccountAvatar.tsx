import type { CurrentUser } from "../types";
import { isPresetAvatarUrl } from "../lib/presetAvatars";
import { AVATAR } from "./icons";
import { ProfileImage } from "./ProfileImage";
import { UserAvatar } from "./UserAvatar";

export function AccountAvatar({ user, size = AVATAR.md }: { user: CurrentUser; size?: number }) {
  const name = user.displayName || user.username;
  const src = user.avatarPreset;
  const fallback = <UserAvatar displayName={name} running={false} size={size} />;
  if (!isPresetAvatarUrl("agents", src)) return fallback;
  return (
    <span className="inline-flex shrink-0 overflow-hidden rounded-full" style={{ width: size, height: size }}>
      <ProfileImage src={src} alt="" fallback={fallback} className="size-full" />
    </span>
  );
}
