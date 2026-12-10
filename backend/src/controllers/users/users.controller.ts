import type { Request, Response } from "express";
import {
  listUsers,
  upsertInvitedUser,
  updateUserProfileRecord,
} from "../../services/auth/auth.service.js";
import { sendUserInviteEmail } from "../../services/auth/inviteEmail.service.js";
import { signInviteSetPasswordToken } from "../../utils/jwt.js";
import { env } from "../../env.js";
import type { InviteUserInput, UpdateUserInput } from "../../validators/users.validators.js";

export async function listUsersHandler(
  _req: Request,
  res: Response,
): Promise<void> {
  const users = await listUsers();
  res.status(200).json({ users });
}

export async function inviteUserHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const { email, role } = req.body as InviteUserInput;
  const inviter = req.user!;
  const { userId } = await upsertInvitedUser(email, role ?? "user");
  const inviteToken = signInviteSetPasswordToken({ sub: userId, email });
  try {
    await sendUserInviteEmail({
      to: email,
      invitedByEmail: inviter.email,
      invitedByUsername: inviter.username,
      inviteToken,
    });
  } catch (err) {
    // Test servers without email: hand the admin the set-password link to send themselves.
    // The invited person still chooses their own password; nobody else sees it.
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not configured/i.test(msg)) throw err;
    const base = env.INVITE_APP_URL.replace(/\/$/, "");
    res.status(200).json({
      ok: true,
      message: "Email isn't set up on this server. Copy the link below and send it to the person yourself (valid 7 days).",
      setPasswordUrl: `${base}/invite/set-password?token=${encodeURIComponent(inviteToken)}`,
    });
    return;
  }

  res.status(200).json({ ok: true, message: "Invitation email sent." });
}

export async function patchUserHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const actor = req.user!;
  const { id: targetUserId } = req.params as { id: string };
  const { username, fullName, isActive, role, reason } = req.body as UpdateUserInput;

  const user = await updateUserProfileRecord({
    targetUserId,
    updatedByUserId: actor.sub,
    username,
    fullName,
    isActive,
    role,
    reason,
  });

  res.status(200).json({ user });
}
