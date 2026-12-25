const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const validateRequest = require('../middleware/validateRequest');
const authenticateToken = require('../middleware/authenticateToken');
const authorizeRoles = require('../middleware/authorizeRoles');
const { registerSchema, loginSchema } = require('../validators/userValidator');

// Lists every account, so admins only.
router.get('/', authenticateToken, authorizeRoles('admin'), userController.listUsers);
router.post('/register', validateRequest(registerSchema), userController.register);
router.post('/login', validateRequest(loginSchema), userController.login);

module.exports = router;
