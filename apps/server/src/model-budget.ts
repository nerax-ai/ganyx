import { ApiError } from './errors';

export class ModelBudget {
  #reserved = 0;
  #input = 0;
  #output = 0;
  #estimated = false;
  constructor(readonly limit: number, readonly parallel = false) {}

  // Preserve the existing allowance for ordinary and concurrent calls. Larger
  // serial runs can spend half the total on one response, leaving room for tools.
  get outputLimit() { return this.parallel ? 4096 : Math.max(4096, Math.floor(this.limit / 2)); }
  get usage() { return { inputTokens: this.#input, outputTokens: this.#output, estimated: this.#estimated }; }

  reserve(estimatedInput: number) {
    const maxOutputTokens = Math.min(this.outputLimit, this.limit - this.#input - this.#output - this.#reserved - estimatedInput);
    if (maxOutputTokens < 1) throw new ApiError('budget_exceeded', 422, 'Insufficient tokens remain to call the model; create a new session, split the task or increase maximum total tokens in execution limits.');
    const reservation = estimatedInput + maxOutputTokens;
    this.#reserved += reservation;
    let recorded = false;
    const charge = (inputTokens: number, outputTokens: number, estimated: boolean) => {
      recorded = true;
      this.#reserved -= reservation;
      this.#input += inputTokens; this.#output += outputTokens; this.#estimated ||= estimated;
      return { inputTokens, outputTokens, estimated };
    };
    return {
      maxOutputTokens,
      record: (input?: number, output?: number) => {
        if (recorded || [input, output].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0)))
          throw new ApiError('invalid_model_usage', 422, 'Model returned invalid usage');
        // Upstream decoders may report 0/0 for missing usage; it is not proof of a free call.
        const placeholder = input === 0 && output === 0;
        const usage = charge(placeholder ? estimatedInput : input ?? estimatedInput,
          placeholder ? maxOutputTokens : output ?? maxOutputTokens,
          placeholder || input === undefined || output === undefined);
        if (this.#input + this.#output + this.#reserved > this.limit)
          throw new ApiError('budget_exceeded', 422, 'Actual model usage exceeded the task token budget');
        return usage;
      },
      close: () => { if (!recorded) charge(estimatedInput, maxOutputTokens, true); },
    };
  }
}
