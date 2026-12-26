/**
 * Just enough of the ONNX file format (protobuf) to write a small model, or to add steps to one: a file with more fields
 * after its last is read as one with both.
 */
type Field = Buffer<ArrayBuffer>;

function varint(value: number): Field {
  const bytes = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128);
  return Buffer.from([...bytes, value]);
}

const field = (number: number, value: number | string | Uint8Array): Field => {
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value as Uint8Array);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
};
const message = (...fields: Field[]) => Buffer.concat(fields);

/** A step of a model. Attributes are whole numbers or lists of them. */
export function node(type: string, inputs: string[], output: string, attributes: Record<string, number | number[]> = {}): Field {
  return field(1, message(...inputs.map(name => field(1, name)), field(2, output), field(4, type),
    ...Object.entries(attributes).map(([name, value]) => field(5, message(field(1, name),
      ...(typeof value === "number" ? [field(3, value), field(20, 2)] : [...value.map(v => field(8, v)), field(20, 7)]))))));
}

/** Numbers a model holds: decimal ones, or whole ones where a step asks for them. */
export function constant(name: string, dims: number[], values: Float32Array | BigInt64Array): Field {
  return field(5, message(...dims.map(d => field(1, d)), field(2, values instanceof Float32Array ? 1 : 7), field(8, name),
    field(9, new Uint8Array(values.buffer, values.byteOffset, values.byteLength))));
}

const tensor = (name: string, dims: Array<number | string>) => message(field(1, name), field(2, field(1, message(field(1, 1),
  field(2, message(...dims.map(d => field(1, typeof d === "number" ? field(1, d) : field(2, d)))))))));

export const graph = (...parts: Field[]) => field(7, message(...parts));

/** A whole model of one input and one output, both decimal numbers. */
export function model(input: [name: string, ...dims: Array<number | string>], output: [name: string, ...dims: Array<number | string>], parts: Field[], notes: Record<string, string | number>): Field {
  const [from, ...fromDims] = input, [to, ...toDims] = output;
  return message(field(1, 7), graph(field(2, "scarlet"), ...parts, field(11, tensor(from, fromDims)), field(12, tensor(to, toDims))), field(8, field(2, 13)),
    ...Object.entries(notes).map(([key, value]) => field(14, message(field(1, key), field(2, String(value))))));
}
