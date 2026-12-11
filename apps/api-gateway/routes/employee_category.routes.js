import { number, z, ZodError } from 'zod';
import { employeeClient } from '../grpc/employee-category.client.js';

export default function registerEmployeeCategoryRoutes(app) {
    // ✅ Schema for creating Employee Category
    const createEmployeeCategorySchema = z.object({
        organization_id: z.string({ required_error: 'Organization ID is required' }),
        name: z.string({ required_error: 'Category name is required' }).min(2, 'Name must have at least 2 characters'),
        description: z.string().optional().nullable(),
        is_active: z.boolean().default(true),
        employment_type: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_ ]+$/, 'employment_type can contain letters, numbers, spaces, underscore').optional().default('PROBATION').transform(v => v.replace(/\s+/g,'_').toUpperCase()),
    });

    // 🟢 Create Employee Category
    app.openapi(
        {
            method: 'post',
            path: '/employee-categories',
            tags: ['Employee Categories'],
            summary: 'Create a new employee category',
            request: {
                body: {
                    content: {
                        'application/json': {
                            schema: createEmployeeCategorySchema
                        }
                    }
                }
            },
            responses: {
                201: {
                    description: 'Employee Category created successfully',
                    content: {
                        'application/json': {
                            schema: z.object({
                                id: z.string(),
                                name: z.string(),
                                organization_id: z.string(),
                                created_at: z.string()
                            })
                        }
                    }
                }
            }
        },
        async (c) => {
            try {
                const body = await c.req.json();
                const parsed = createEmployeeCategorySchema.parse(body);

                const payload = {
                    ...parsed
                };

                const response = await new Promise((resolve, reject) => {
                    employeeClient.CreateEmployeeCategory(payload, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                return c.json(response, 201);
            } catch (error) {
                if (error instanceof ZodError) {
                    return c.json({
                        error: 'Validation failed',
                        details: error.errors.map(e => ({
                            field: e.path.join('.'),
                            message: e.message
                        }))
                    }, 400);
                }
                return c.json({ error: error.message }, 500);
            }
        }
    );

    // 🟣 Get Employee Category by ID
    app.openapi(
        {
            method: 'get',
            path: '/employee-categorie/{id}',
            tags: ['Employee Categories'],
            summary: 'Get an employee category by ID',
            request: {
                params: z.object({ id: z.string({ required_error: 'ID is required' }) }),
                query: z.object({ organization_id: z.string().optional() })
            },
            responses: {
                200: {
                    description: 'Employee category details',
                    content: {
                        'application/json': {
                            schema: createEmployeeCategorySchema.extend({
                                id: z.string(),
                                created_at: z.string(),
                                updated_at: z.string().optional()
                            })
                        }
                    }
                },
                404: { description: 'Employee category not found' }
            }
        },
        async (c) => {
            try {
                const id = c.req.param('id');
                const { organization_id } = c.req.query();

                const response = await new Promise((resolve, reject) => {
                    employeeClient.GetEmployeeCategory({ id, organization_id }, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                if (!response) return c.json({ error: 'Employee category not found' }, 404);

                return c.json(response);
            } catch (error) {
                return c.json({ error: error.message }, 500);
            }
        }
    );

    // 🟡 List All Employee Categories
    app.openapi(
        {
            method: 'get',
            path: '/employee-categories/all',
            tags: ['Employee Categories'],
            summary: 'List all employee categories for an organization',
            request: {
                query: z.object({
                    organization_id: z.string({ required_error: 'Organization ID is required' }),
                })
            },
            responses: {
                    200: {
                        description: 'List of employee categories',
                        content: {
                            'application/json': {
                                schema: z.array(
                                    z.object({
                                        id: z.string(),
                                        name: z.string(),
                                        organization_id: z.string()
                                    })
                                )
                            }
                        }
                    }
                }
        },


        // 🟡 List All Employee Categories
        async (c) => {
            try {
                const {
                    organization_id,
                } = c.req.query();

                const parsed = {
                    organization_id,
                };

                const response = await new Promise((resolve, reject) => {
                    employeeClient.ListEmployeeAllCategories(parsed, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                return c.json(response);
            } catch (error) {
                if (error instanceof ZodError) {
                    return c.json({
                        error: 'Validation failed',
                        details: error.errors.map(e => ({
                            field: e.path.join('.'),
                            message: e.message
                        }))
                    }, 400);
                }
                return c.json({ error: error.message }, 500);
            }
        }
    );
    app.openapi(
        {
            method: 'get',
            path: '/employee-categories',
            tags: ['Employee Categories'],
            summary: 'List all employee categories for an organization',
            request: {
                query: z.object({
                    organization_id: z.string({ required_error: 'Organization ID is required' }),
                    page: z.coerce.number().default(1),
                    limit: z.coerce.number().default(10),
                    search: z.string().optional(),
                    sort_by: z.string().optional(),
                    sort_order: z.string().optional()
                })
            },
            responses: {
                    200: {
                        description: 'List of employee categories',
                        content: {
                            'application/json': {
                                schema: z.array(
                                    z.object({
                                        id: z.string(),
                                        name: z.string(),
                                        organization_id: z.string()
                                    })
                                )
                            }
                        }
                    }
                }
        },
        async (c) => {
            try {
                const {
                    organization_id,
                    page,
                    limit,
                    search,
                    sort_by,
                    sort_order
                } = c.req.query();

                const parsed = {
                    organization_id,
                    page,
                    limit,
                    search,
                    sort_by,
                    sort_order
                };

                const response = await new Promise((resolve, reject) => {
                    employeeClient.ListEmployeeCategories(parsed, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                return c.json(response);
            } catch (error) {
                if (error instanceof ZodError) {
                    return c.json({
                        error: 'Validation failed',
                        details: error.errors.map(e => ({
                            field: e.path.join('.'),
                            message: e.message
                        }))
                    }, 400);
                }
                return c.json({ error: error.message }, 500);
            }
        }
    );

    // 🔵 Update Employee Category
    app.openapi(
        {
            method: 'put',
            path: '/employee-categories/{id}',
            tags: ['Employee Categories'],
            summary: 'Update an existing employee category',
            request: {
                params: z.object({
                    id: z.string({ required_error: 'Category ID is required' })
                }),
                body: {
                    content: {
                        'application/json': {
                            schema: createEmployeeCategorySchema.partial().extend({
                                organization_id: z.string({ required_error: 'Organization ID is required' })
                            })
                        }
                    }
                }
            },
            responses: {
                200: {
                    description: 'Employee category updated successfully',
                    content: {
                        'application/json': {
                            schema: z.object({
                                id: z.string(),
                                name: z.string(),
                                organization_id: z.string(),
                                updated_at: z.string().optional()
                            })
                        }
                    }
                },
                400: { description: 'Validation failed' },
                404: { description: 'Category not found' }
            }
        },
        async (c) => {
            try {
                const id = c.req.param('id');
                const body = await c.req.json();

                const categoryExists = await new Promise((resolve, reject) => {
                    employeeClient.GetEmployeeCategory({ id, organization_id: body.organization_id }, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp.category);
                    });
                })

                if (!categoryExists) return c.json({ error: 'Category not found' }, 404);

                // Validate input
                if (typeof body?.employment_type === 'string') {
                    body.employment_type = body.employment_type.trim().replace(/\s+/g,'_').toUpperCase()
                }
                const parsed = createEmployeeCategorySchema.partial().extend({
                    organization_id: z.string({ required_error: 'Organization ID is required' })
                }).parse(body);

                const payload = {
                    id,
                    ...parsed
                };

                const response = await new Promise((resolve, reject) => {
                    employeeClient.UpdateEmployeeCategory(payload, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                if (!response) return c.json({ error: 'Employee category not found' }, 404);

                return c.json(response);
            } catch (error) {
                if (error instanceof ZodError) {
                    return c.json({
                        error: 'Validation failed',
                        details: error.errors.map(e => ({
                            field: e.path.join('.'),
                            message: e.message
                        }))
                    }, 400);
                }
                return c.json({ error: error.message }, 500);
            }
        }
    );
    // 🔴 Delete Employee Category
    app.openapi(
        {
            method: 'delete',
            path: '/employee-categories/{id}',
            tags: ['Employee Categories'],
            summary: 'Soft delete an employee category by ID',
            request: {
                params: z.object({
                    id: z.string({ required_error: 'Category ID is required' })
                }),
                query: z.object({ organization_id: z.string().optional() })
            },
            responses: {
                200: {
                    description: 'Employee category deleted successfully',
                    content: {
                        'application/json': {
                            schema: z.object({
                                success: z.boolean(),
                                message: z.string()
                            })
                        }
                    }
                },
                400: { description: 'Validation failed' },
                404: { description: 'Category not found' },
                500: { description: 'Internal server error' }
            }
        },
        async (c) => {
            try {
                const { id } = c.req.param();
                const { organization_id } = c.req.query();

                const categoryExists = await new Promise((resolve, reject) => {
                    employeeClient.GetEmployeeCategory({ id, organization_id }, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp.category);
                    });
                })

                if (!categoryExists) return c.json({ error: 'Category not found' }, 404);

                const response = await new Promise((resolve, reject) => {
                    employeeClient.DeleteEmployeeCategory({ id, organization_id }, (err, resp) => {
                        if (err) return reject(err);
                        resolve(resp);
                    });
                });

                return c.json(response, 200);
            } catch (error) {
                console.error('DeleteEmployeeCategory API Error:', error);
                return c.json({ error: error.message }, 500);
            }
        }
    );

}

