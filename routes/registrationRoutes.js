// This route is for the enugu summit sha

const express = require('express');
const { body } = require('express-validator');
const router = express.Router();
const registrationController = require('../controllers/registrationController');
const authMiddleware = require('../middleware/authMiddleware');
const requireSuperAdmin = require('../middleware/requireSuperAdmin');

// Validation for form fields
router.post('/register', [
  body('firstname').not().isEmpty().withMessage('First name is required'),
  body('lastname').not().isEmpty().withMessage('Last name is required'),
  body('email').isEmail().withMessage('Invalid email address'),
  body('location').not().isEmpty().withMessage('Location is required'),
], registrationController.register);

// Everyone's name, email and phone: super admins only. (It used to be public.)
router.get('/registrations', authMiddleware, requireSuperAdmin, registrationController.getRegistrations);

module.exports = router;