/**
 * A lowercase DNS name under the .anyone TLD: one or more LDH labels (1-63 chars, no leading or
 * trailing hyphen), 253 chars total at most. Anything else (URL metacharacters, uppercase,
 * Unicode controls) is rejected.
 */
export const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+anyone$/;
