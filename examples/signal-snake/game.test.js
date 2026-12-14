const assert = require('node:assert/strict');
const test = require('node:test');
const Snake = require('./engine.js');

function playing(snake, dir = 'right', food = { x: 0, y: 0 }, score = 0) {
  return { snake, food, dir, score, status: 'playing' };
}

const row = [{ x: 2, y: 4 }, { x: 1, y: 4 }, { x: 0, y: 4 }];

test('advances the head and removes the tail without changing the score', () => {
  const state = playing(row);
  assert.deepEqual(Snake.step(state), {
    ...state,
    snake: [{ x: 3, y: 4 }, row[0], row[1]],
  });
});

test('blocks immediate and queued reversals until a move commits the turn', () => {
  const state = playing(row);
  assert.equal(Snake.turn(state, 'left').dir, 'right');
  const queued = Snake.turn(state, 'up');
  const attemptedReverse = Snake.turn(queued, 'left');
  assert.equal(attemptedReverse.dir, 'up');
  const moved = Snake.step(attemptedReverse);
  assert.deepEqual(moved.snake[0], { x: 2, y: 3 });
  assert.equal(Snake.turn(moved, 'down').dir, 'up');
  assert.equal(Snake.turn(moved, 'left').dir, 'left');
});

test('grows by one, scores one point, and spawns food on a free cell', () => {
  const fruit = { x: 3, y: 4 };
  const grown = Snake.step(playing(row, 'right', fruit, 6));
  assert.deepEqual(grown.snake, [fruit, ...row]);
  assert.equal(grown.score, 7);
  assert.equal(grown.status, 'playing');
  assert.ok(grown.food);
  for (const coordinate of [grown.food.x, grown.food.y]) {
    assert.ok(Number.isInteger(coordinate) && coordinate >= 0 && coordinate < 20);
  }
  assert.ok(!grown.snake.some(cell => cell.x === grown.food.x && cell.y === grown.food.y));
});

test('loses when the next move crosses the board edge', () => {
  const state = playing([{ x: 19, y: 4 }, { x: 18, y: 4 }, { x: 17, y: 4 }]);
  assert.equal(Snake.step(state).status, 'lost');
});

test('loses on a body collision and can enter a vacating tail cell', () => {
  const loop = [{ x: 2, y: 2 }, { x: 2, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }];
  const collision = playing([...loop, { x: 1, y: 3 }], 'left');
  assert.equal(Snake.step(collision).status, 'lost');
  const moved = Snake.step(playing(loop, 'left'));
  assert.equal(moved.status, 'playing');
  assert.deepEqual(moved.snake, [loop[3], ...loop.slice(0, -1)]);
});

test('wins and clears food when the final fruit fills the 20 by 20 board', () => {
  const path = Array.from({ length: 400 }, (_, index) => {
    const y = Math.floor(index / 20);
    const column = index % 20;
    return { x: y % 2 === 0 ? column : 19 - column, y };
  });
  const food = path.pop();
  const snake = path.reverse();
  const won = Snake.step(playing(snake, 'left', food, 396));
  assert.deepEqual(won, {
    snake: [food, ...snake],
    food: null,
    dir: 'left',
    score: 397,
    status: 'won',
  });
});
