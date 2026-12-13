// A class of the project: a flow makes one with import: tally and new:, and calls its methods.
export default class Tally {
  constructor(start = 0) {
    this.total = start;
  }

  add(amount = 1) {
    this.total += amount;
    return this.total;
  }
}
