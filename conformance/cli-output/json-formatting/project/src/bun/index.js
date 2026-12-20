export default async function (input) {
  switch (input?.kind) {
    case 'numbers':
      return {
        z: 1.0,
        a: -0.0,
        m: 1.5,
        big: 1e21,
        small: 1e-7,
      };
    case 'nil':
      return null;
    case 'primitives':
      return {
        zero: 0,
        flag: false,
        empty: '',
        nothing: null,
      };
    case 'hello':
      return 'hello';
    default:
      return {};
  }
}
