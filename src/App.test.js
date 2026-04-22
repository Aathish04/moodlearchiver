import { render, screen } from '@testing-library/react';
import { CookiesProvider } from 'react-cookie';
import App from './App';
import { getSelectedCourses, getValidSelectedCourseIds, normalizeCourseIds } from './CardComponents';

const courses = [
  { id: 101, shortname: 'UCS2502', fullname: 'Microprocessors', displayname: 'UCS2502 - Microprocessors' },
  { id: 202, shortname: 'UMA2101', fullname: 'Maths', displayname: 'UMA2101 - Maths' }
];

beforeEach(() => {
  localStorage.clear();
});

test('renders MoodleArchiver title', async () => {
  render(
    <CookiesProvider>
      <App />
    </CookiesProvider>
  );

  expect(await screen.findByText(/Login to Moodle/i)).toBeInTheDocument();
  expect(screen.getByAltText(/MoodleArchiver/i)).toBeInTheDocument();
});

test('normalizes saved course ids and removes empty values', () => {
  expect(normalizeCourseIds(['101', '', null, '101', 202, '  '])).toEqual(['101', '202']);
});

test('counts only selected ids that still belong to real courses', () => {
  expect(getValidSelectedCourseIds(['', '101', '999', '202'], courses)).toEqual(['101', '202']);
  expect(getSelectedCourses(courses, ['', '101', '999'])).toEqual([courses[0]]);
});
