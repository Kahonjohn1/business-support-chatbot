import { gmailAdapter } from "./gmail.ts";
import { outlookAdapter } from "./outlook.ts";
import { zohoAdapter } from "./zoho.ts";
import { EMAIL_PROVIDER_IDS, type EmailProviderAdapter, type EmailProviderId } from "../types.ts";

export const EMAIL_PROVIDER_ADAPTERS: Readonly<Record<EmailProviderId, EmailProviderAdapter>> = {
  gmail: gmailAdapter,
  outlook: outlookAdapter,
  zoho: zohoAdapter,
};

export function isConfiguredEmailProvider(value: string): value is EmailProviderId {
  return (EMAIL_PROVIDER_IDS as readonly string[]).includes(value);
}
