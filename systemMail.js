// Automatic emails leave from a real mailbox: Gmail shows that mailbox's profile
// picture (the PI logo) beside the message.
const FALLBACK_FROM = () => process.env.EMAIL_FROM || 'onboarding@resend.dev';
const SYSTEM_FROM = () => process.env.SYSTEM_EMAIL_FROM || 'PI <info@pi2701.com>';

/** Sends from info@, or from the regular address when Resend refuses that sender. */
async function sendSystemEmail(resend, message) {
  try {
    const result = await resend.emails.send({from: SYSTEM_FROM(), ...message});
    if (!result?.error) return result;
    console.error('❌ Email refused from the system sender:', result.error.message || result.error);
  } catch (error) {
    console.error('❌ Email failed from the system sender:', error?.message || error);
  }
  return resend.emails.send({from: FALLBACK_FROM(), ...message});
}

module.exports = {sendSystemEmail};
