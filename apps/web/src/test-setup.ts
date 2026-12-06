// Shared setup of the web unit tests. Testing Library waits at most one second by default for an asynchronous update
// (`waitFor`, `findBy...`). On a loaded CI runner a first render of the form can take longer than that on its own, and the
// login test then failed although the code was right (seen on main after a merge: "signs in and goes to the dashboard",
// 1.3 s). Five seconds keeps a real hang visible without making the tests depend on runner speed.
import { configure } from '@testing-library/react';

configure({ asyncUtilTimeout: 5000 });
