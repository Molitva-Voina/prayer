const { prisma } = require('../src/api/models');
const { encryptInvitationToken } = require('../src/utils/invitation-token');

async function main() {
  const rows = await prisma.$queryRaw`
    SELECT export.session_id AS "sessionId", export.token, invitation.id AS "invitationId"
    FROM prayer.legacy_invite_exports AS export
    JOIN prayer.session_invitations AS invitation
      ON invitation.session_id = export.session_id
     AND invitation.token_hash = encode(sha256(convert_to(export.token, 'UTF8')), 'hex')
    WHERE invitation.revoked_at IS NULL
  `;
  for (const row of rows) {
    await prisma.$transaction(async (tx) => {
      await tx.sessionInvitation.update({
        where: { id: row.invitationId },
        data: { tokenCiphertext: encryptInvitationToken(row.token), legacyPermanent: true },
      });
      await tx.$executeRaw`DELETE FROM prayer.legacy_invite_exports WHERE session_id = ${row.sessionId}`;
    });
  }
  process.stdout.write(`Sealed ${rows.length} legacy session invitation(s)\n`);
}

main()
  .catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
