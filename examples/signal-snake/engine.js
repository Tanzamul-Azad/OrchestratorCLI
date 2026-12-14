(function () {
  'use strict';

  const size = 20;
  const vectors = new Map([
    ['up', { x: 0, y: -1 }],
    ['down', { x: 0, y: 1 }],
    ['left', { x: -1, y: 0 }],
    ['right', { x: 1, y: 0 }],
  ]);
  const opposite = { up: 'down', down: 'up', left: 'right', right: 'left' };
  const lastMove = new WeakMap();

  function cellIndex(cell) {
    return cell.y * size + cell.x;
  }

  function spawnFood(snake) {
    const occupied = new Set(snake.map(cellIndex));
    const free = [];
    for (let index = 0; index < size * size; index += 1) {
      if (!occupied.has(index)) free.push(index);
    }
    if (free.length === 0) return null;

    const index = free[Math.floor(Math.random() * free.length)];
    return { x: index % size, y: Math.floor(index / size) };
  }

  function create() {
    const snake = [{ x: 10, y: 10 }, { x: 9, y: 10 }, { x: 8, y: 10 }];
    return { snake, food: spawnFood(snake), dir: 'right', score: 0, status: 'playing' };
  }

  function turn(state, dir) {
    if (state.status !== 'playing' || !vectors.has(dir)) return state;

    // Validate queued turns against the direction of the last actual move.
    const committedDir = lastMove.get(state) ?? state.dir;
    if (dir === opposite[committedDir] || dir === state.dir) return state;

    const next = { ...state, dir };
    lastMove.set(next, committedDir);
    return next;
  }

  function step(state) {
    if (state.status !== 'playing') return state;

    const { snake, food, dir, score } = state;
    const vector = vectors.get(dir);
    const head = { x: snake[0].x + vector.x, y: snake[0].y + vector.y };
    if (head.x < 0 || head.x >= size || head.y < 0 || head.y >= size) {
      return { ...state, status: 'lost' };
    }

    const grows = food !== null && head.x === food.x && head.y === food.y;
    // A moving tail vacates its cell on the same tick.
    const body = grows ? snake : snake.slice(0, -1);
    if (body.some(cell => cell.x === head.x && cell.y === head.y)) {
      return { ...state, status: 'lost' };
    }

    const nextSnake = [head, ...body];
    if (!grows) return { ...state, snake: nextSnake };

    const nextFood = spawnFood(nextSnake);
    return {
      snake: nextSnake,
      food: nextFood,
      dir,
      score: score + 1,
      status: nextFood === null ? 'won' : 'playing',
    };
  }

  const Snake = { create, turn, step };
  globalThis.Snake = Snake;
  if (typeof module !== 'undefined' && module.exports) module.exports = Snake;
}());
