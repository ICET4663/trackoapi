import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GoogleAuth } from "google-auth-library";

// Tracko's internal language codes are bare ISO 639-1 (matches the frontend's
// SUPPORTED_LANGUAGES in src/i18n/index.ts). Google Cloud Translation v2 accepts these
// directly; Speech-to-Text needs full BCP-47 region tags, hence the separate map below.
const SUPPORTED_LANGUAGES = ["en", "ha", "yo", "ig"] as const;
type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

const SPEECH_LANGUAGE_TAGS: Record<SupportedLanguage, string> = {
  // Chirp 2 does not currently list en-NG for synchronous recognition. en-US is
  // supported in the configured region and handles Nigerian English recordings.
  en: "en-US",
  ha: "ha-NG",
  yo: "yo-NG",
  ig: "ig-NG",
};

function isSupportedLanguage(
  value: string | null | undefined,
): value is SupportedLanguage {
  return (
    value != null && (SUPPORTED_LANGUAGES as readonly string[]).includes(value)
  );
}

@Injectable()
export class TranslationProviderService {
  private readonly logger = new Logger(TranslationProviderService.name);

  constructor(private readonly config: ConfigService) {}

  status() {
    const apiKey = this.config.get<string>("GOOGLE_CLOUD_API_KEY");
    const speechV2 = this.speechV2Credentials();
    return {
      provider: "google",
      mode: apiKey || speechV2 ? "configured" : "mock",
      translationEnabled: Boolean(speechV2 || apiKey),
      transcriptionEnabled: Boolean(speechV2 || apiKey),
      transcriptionApi: speechV2
        ? "speech-to-text-v2-chirp"
        : apiKey
          ? "speech-to-text-v1-english-fallback"
          : "none",
      multilingualTranscriptionEnabled: Boolean(speechV2),
      supportedLanguages: SUPPORTED_LANGUAGES,
      requiredEnv: {
        translation: ["GOOGLE_CLOUD_API_KEY"],
        multilingualTranscription: [
          "GOOGLE_CLOUD_PROJECT_ID",
          "GOOGLE_CLOUD_CLIENT_EMAIL",
          "GOOGLE_CLOUD_PRIVATE_KEY",
        ],
      },
    };
  }

  // Best-effort by design: a message must still send even if translation fails or isn't
  // configured. Returns null (not a fake translation) on any failure - callers must treat
  // null as "no translation available" and fall back to showing only the original text.
  async translate(
    text: string,
    targetLanguage: string,
    sourceLanguage?: string,
  ): Promise<{
    translatedText: string;
    detectedSourceLanguage?: string;
  } | null> {
    const { result } = await this.translateWithReason(text, targetLanguage, sourceLanguage);
    return result;
  }

  // Same as translate(), but on failure `reason` carries Google's own error text, so a
  // voice note can say why its English translation is missing (Vercel logs are not at hand).
  async translateWithReason(
    text: string,
    targetLanguage: string,
    sourceLanguage?: string,
  ): Promise<{
    result: { translatedText: string; detectedSourceLanguage?: string } | null;
    reason?: string;
  }> {
    const trimmed = text.trim();
    if (!trimmed || !isSupportedLanguage(targetLanguage)) return { result: null };
    const reasons: string[] = [];

    // Prefer Translation v3 with the same service account used by Chirp. This avoids
    // coupling voice translation to a browser/Maps-restricted API key. Keep v2 as a
    // fallback for deployments that only have GOOGLE_CLOUD_API_KEY configured.
    const credentials = this.speechV2Credentials();
    if (credentials) {
      const authenticated = await this.translateV3(
        trimmed,
        targetLanguage,
        sourceLanguage,
        credentials,
      );
      if (authenticated.result) return { result: authenticated.result };
      reasons.push(`service account: ${authenticated.reason}`);
    }

    const apiKey = this.config.get<string>("GOOGLE_CLOUD_API_KEY");
    if (!apiKey) {
      return { result: null, reason: reasons.join("; ") || "translation is not configured" };
    }

    try {
      const response = await fetch(
        `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            q: trimmed,
            target: targetLanguage,
            ...(sourceLanguage && isSupportedLanguage(sourceLanguage)
              ? { source: sourceLanguage }
              : {}),
            format: "text",
          }),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        data?: {
          translations?: {
            translatedText: string;
            detectedSourceLanguage?: string;
          }[];
        };
        error?: { message?: string };
      } | null;
      const translation = payload?.data?.translations?.[0];
      if (!response.ok || !translation?.translatedText) {
        const reason = payload?.error?.message ?? `HTTP ${response.status} ${response.statusText}`;
        this.logger.warn(`translate() failed: ${reason}`);
        reasons.push(`API key: ${reason}`);
        return { result: null, reason: reasons.join("; ") };
      }
      return {
        result: {
          translatedText: translation.translatedText,
          detectedSourceLanguage: translation.detectedSourceLanguage,
        },
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`translate() threw: ${reason}`);
      reasons.push(`API key: ${reason}`);
      return { result: null, reason: reasons.join("; ") };
    }
  }

  private async translateV3(
    text: string,
    targetLanguage: SupportedLanguage,
    sourceLanguage: string | undefined,
    credentials: { projectId: string; clientEmail: string; privateKey: string },
  ): Promise<{
    result: { translatedText: string; detectedSourceLanguage?: string } | null;
    reason?: string;
  }> {
    try {
      const auth = new GoogleAuth({
        credentials: {
          client_email: credentials.clientEmail,
          private_key: credentials.privateKey,
        },
        projectId: credentials.projectId,
        scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      });
      const accessToken = await auth.getAccessToken();
      if (!accessToken) return { result: null, reason: "empty access token" };

      const response = await fetch(
        `https://translation.googleapis.com/v3/projects/${encodeURIComponent(credentials.projectId)}:translateText`,
        {
          method: "POST",
          signal: AbortSignal.timeout(12_000),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [text],
            mimeType: "text/plain",
            targetLanguageCode: targetLanguage,
            ...(sourceLanguage && isSupportedLanguage(sourceLanguage)
              ? { sourceLanguageCode: sourceLanguage }
              : {}),
          }),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        translations?: {
          translatedText?: string;
          detectedLanguageCode?: string;
        }[];
        error?: { message?: string };
      } | null;
      const translation = payload?.translations?.[0];
      if (!response.ok || !translation?.translatedText?.trim()) {
        const reason = payload?.error?.message ?? `HTTP ${response.status} ${response.statusText}`;
        this.logger.warn(`translateV3() failed: ${reason}`);
        return { result: null, reason };
      }
      return {
        result: {
          translatedText: translation.translatedText,
          detectedSourceLanguage: translation.detectedLanguageCode,
        },
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`translateV3() threw: ${reason}`);
      return { result: null, reason };
    }
  }

  // Same best-effort contract as translate(): null means "not available", never a fake
  // transcript. languageHint narrows Google's guess among Tracko's 4 supported languages
  // (passed as alternativeLanguageCodes) rather than forcing a single language.
  // On failure, `reason` carries Google's own error text (when available) so the caller
  // can surface something more actionable than a generic message - this is the only way
  // to see why a live transcription failed without direct access to Vercel's logs.
  async transcribe(
    base64Audio: string,
    mimeType: string,
    languageHint?: string,
  ): Promise<{ transcript: string; detectedLanguage?: string; reason?: string } | null> {
    const apiKey = this.config.get<string>("GOOGLE_CLOUD_API_KEY");
    const primary = isSupportedLanguage(languageHint) ? languageHint : "en";
    if (!base64Audio.trim()) return null;

    const speechV2 = this.speechV2Credentials();
    if (speechV2) return this.transcribeV2(base64Audio, primary, speechV2);
    // The legacy V1 recognizer does not provide the Chirp coverage Tracko needs for
    // Hausa, Igbo, and Yoruba. Keep it only as an English fallback while V2 service
    // account credentials are being configured.
    if (!apiKey || primary !== "en") return null;

    const alternatives = SUPPORTED_LANGUAGES.filter(
      (code) => code !== primary,
    ).map((code) => SPEECH_LANGUAGE_TAGS[code]);

    try {
      const response = await fetch(
        `https://speech.googleapis.com/v1/speech:recognize?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({
            config: {
              encoding: this.encodingForMimeType(mimeType),
              languageCode: SPEECH_LANGUAGE_TAGS[primary],
              alternativeLanguageCodes: alternatives,
              enableAutomaticPunctuation: true,
            },
            audio: { content: base64Audio },
          }),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        results?: {
          alternatives?: { transcript?: string }[];
          languageCode?: string;
        }[];
        error?: { message?: string };
      } | null;
      const result = payload?.results?.[0];
      const transcript = result?.alternatives?.[0]?.transcript?.trim();
      if (!response.ok || !transcript) {
        this.logger.warn(
          `transcribe() failed: ${payload?.error?.message ?? response.statusText}`,
        );
        return null;
      }
      const detected = result?.languageCode?.split("-")[0];
      return {
        transcript,
        detectedLanguage: isSupportedLanguage(detected) ? detected : undefined,
      };
    } catch (error) {
      this.logger.warn(
        `transcribe() threw: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private speechV2Credentials() {
    const projectId = this.config
      .get<string>("GOOGLE_CLOUD_PROJECT_ID")
      ?.trim();
    const clientEmail = this.config
      .get<string>("GOOGLE_CLOUD_CLIENT_EMAIL")
      ?.trim();
    const privateKey = this.config
      .get<string>("GOOGLE_CLOUD_PRIVATE_KEY")
      ?.replace(/\\n/g, "\n")
      .trim();
    if (!projectId || !clientEmail || !privateKey) return null;
    return { projectId, clientEmail, privateKey };
  }

  private async transcribeV2(
    base64Audio: string,
    language: SupportedLanguage,
    credentials: { projectId: string; clientEmail: string; privateKey: string },
  ): Promise<{ transcript: string; detectedLanguage?: string; reason?: string } | null> {
    // Google's v2 Speech API only accepts a regional location (e.g. "us-central1") when
    // the request also targets that region's own API host (`{region}-speech.googleapis.com`).
    // The implicit/default recognizer ("_") used below only works against the "global"
    // host+location pair - calling the global host with a regional location in the path
    // fails with "Expected resource location to be global, but found <region>...". Default
    // to "global" so this works out of the box; recognizeV2() derives the matching host.
    const location =
      this.config.get<string>("GOOGLE_SPEECH_LOCATION")?.trim() || "global";
    const configuredModel = this.config
      .get<string>("GOOGLE_SPEECH_MODEL")
      ?.trim();
    const model = configuredModel || "chirp_2";

    let auth: GoogleAuth;
    let accessToken: string | null | undefined;
    try {
      auth = new GoogleAuth({
        credentials: {
          client_email: credentials.clientEmail,
          private_key: credentials.privateKey,
        },
        projectId: credentials.projectId,
        scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      });
      accessToken = await auth.getAccessToken();
    } catch (error) {
      const reason = `Could not authenticate with the Google service account: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.warn(`transcribeV2() ${reason}`);
      return { transcript: "", reason };
    }
    if (!accessToken) {
      const reason = "Got an empty access token from the Google service account - check GOOGLE_CLOUD_CLIENT_EMAIL/GOOGLE_CLOUD_PRIVATE_KEY.";
      this.logger.warn(`transcribeV2() ${reason}`);
      return { transcript: "", reason };
    }

    const attempt = (recognitionModel: string) =>
      this.recognizeV2(
        base64Audio,
        language,
        credentials.projectId,
        location,
        recognitionModel,
        accessToken as string,
      );

    let result = await attempt(model);
    // Chirp 2 has narrower language coverage than the original Chirp (universal) model -
    // a Hausa/Yoruba/Igbo recording can fail on chirp_2 specifically while working on
    // "chirp". Retry once with the older model before giving up, unless the deployment
    // explicitly pinned a model via env (respect that override, no silent retry).
    if (!result.transcript && !configuredModel && model !== "chirp") {
      this.logger.warn(
        `transcribeV2() retrying ${language} with model "chirp" after "${model}" failed: ${result.reason}`,
      );
      result = await attempt("chirp");
    }
    return result;
  }

  private async recognizeV2(
    base64Audio: string,
    language: SupportedLanguage,
    projectId: string,
    location: string,
    model: string,
    accessToken: string,
  ): Promise<{ transcript: string; detectedLanguage?: string; reason?: string }> {
    this.logger.log(
      `Transcribing ${language} voice audio (${Math.round((base64Audio.length * 3) / 4 / 1024)} KB) with ${model} in ${location}`,
    );
    // A regional location must be paired with that region's own API host - the shared
    // "speech.googleapis.com" host only accepts "global" as the location.
    const host = location === "global" ? "speech.googleapis.com" : `${location}-speech.googleapis.com`;
    try {
      const response = await fetch(
        `https://${host}/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/recognizers/_:recognize`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            config: {
              autoDecodingConfig: {},
              languageCodes: [SPEECH_LANGUAGE_TAGS[language]],
              model,
              features: { enableAutomaticPunctuation: true },
            },
            content: base64Audio,
          }),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        results?: {
          alternatives?: { transcript?: string }[];
          languageCode?: string;
        }[];
        error?: { message?: string; status?: string; details?: unknown };
      } | null;
      const transcript = payload?.results
        ?.flatMap(
          (result) => result.alternatives?.[0]?.transcript?.trim() ?? [],
        )
        .filter(Boolean)
        .join(" ")
        .trim();
      if (!response.ok || !transcript) {
        const reason = payload?.error?.message
          ? `${model}: ${payload.error.message}`
          : !response.ok
            ? `${model}: HTTP ${response.status} ${response.statusText}`
            : `${model}: no speech detected in the recording`;
        this.logger.warn(
          `recognizeV2(model=${model}) failed: HTTP ${response.status} ${response.statusText} - ${payload?.error ? JSON.stringify(payload.error) : "(no transcript in response)"}`,
        );
        return { transcript: "", reason };
      }
      const detected = payload?.results
        ?.find((result) => result.languageCode)
        ?.languageCode?.split("-")[0];
      return {
        transcript,
        detectedLanguage: isSupportedLanguage(detected) ? detected : language,
      };
    } catch (error) {
      const reason = `${model}: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.warn(`recognizeV2(model=${model}) threw: ${reason}`);
      return { transcript: "", reason };
    }
  }

  // Google STT wants a codec name, not a raw MIME type. Covers audio/webm (web
  // recordings) and audio/ogg/wav cleanly. NOTE: native recordings from
  // voice-recording-service.ts are audio/m4a (AAC) - Google's v1 encoding enum has no
  // M4A/AAC entry, so this returns undefined for it and lets Google attempt
  // container auto-detection, which is not reliable for raw AAC. In practice this means
  // native-app transcription via this endpoint may fail even when configured; the
  // client-side transcript (already sent with the message on web/custom builds) remains
  // the primary transcription path, and translation of that pre-existing transcript text
  // is this service's real value-add regardless of which path produced it.
  private encodingForMimeType(mimeType: string): string | undefined {
    const normalized = mimeType.toLowerCase();
    if (normalized.includes("webm")) return "WEBM_OPUS";
    if (normalized.includes("ogg")) return "OGG_OPUS";
    if (normalized.includes("wav")) return "LINEAR16";
    return undefined;
  }
}

