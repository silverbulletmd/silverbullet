/** Raised for what the model can't hold; becomes the refusal's reason */
export class Unsupported extends Error {}

export function refuse(reason: string): never {
  throw new Unsupported(reason);
}
