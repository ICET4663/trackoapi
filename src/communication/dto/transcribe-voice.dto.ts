import { IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class TranscribeVoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  localUri?: string;

  @IsNumber()
  @Min(0)
  @Max(3600)
  durationSeconds!: number;

  // Real audio content, base64-encoded - a bare localUri is a path on the caller's own
  // device that the server can never read. Server-side transcription (Google
  // Speech-to-Text, when configured) needs this to do anything real.
  @IsOptional()
  @IsString()
  base64?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(/^audio\/[a-z0-9.+-]+/i, { message: 'mimeType must be an audio type.' })
  mimeType?: string;

  // ISO 639-1 code (en/ha/yo/ig) - the caller's own preferred language, used to narrow
  // Google's language guess rather than forcing a single language.
  @IsOptional()
  @IsString()
  @MaxLength(10)
  languageHint?: string;
}
