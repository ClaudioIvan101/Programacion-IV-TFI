export function makeLogin({ userRepository, verifyPassword, upgradePassword, issueToken }) {
  return async function login({ email, password }) {
    const user = await userRepository.findCredentialsByEmail(email.toLowerCase());
    const matches = await verifyPassword(password, user?.passwordHash);
    // Correo desconocido, contraseña incorrecta y cuenta inactiva comparten el mismo error.
    if (!matches || user?.status !== 'active') return null;
    await upgradePassword?.(user, password);
    return issueToken(user.id);
  };
}
